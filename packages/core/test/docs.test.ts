import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectConfigInput } from "../src/project-config.js";
import { estimateCost } from "../src/providers/types.js";
import { makeStudio } from "./helpers.js";

type PromptSourceInput = NonNullable<ProjectConfigInput["promptSources"]>[number];
const FIX = join(import.meta.dirname, "fixtures", "chloe");
const fixture = JSON.parse(readFileSync(join(FIX, "project.json"), "utf8"));

/** Spot borsa Chloe rebuilt from the exported shot list and the project's own three documents (unchanged). */
async function chloe() {
  const ctx = makeStudio({ pollsBeforeDone: 0 });
  const { studio } = ctx;
  const project = studio.createProject({ name: fixture.name, aspectRatio: fixture.aspectRatio, styleNote: fixture.styleNote, budgetUsd: 32 });
  studio.updateProject(project.id, { geography: fixture.geography, invariants: fixture.invariants });
  for (const e of fixture.elements) studio.upsertElement({ projectId: project.id, ...e });
  const summary = studio.saveStoryboard(project.id, { scenes: fixture.scenes });
  const dir = dirname((await studio.getBible(project.id)).path);
  for (const f of ["bible.md", "scenes.md", "generation_rules.md", "project_config.json"]) copyFileSync(join(FIX, f), join(dir, f));
  const png = join(mkdtempSync(join(tmpdir(), "chloe-")), "first-frame.png");
  writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
  const frame = await studio.importAsset({ projectId: project.id, source: png, name: "first frame" });
  const scene = (n: number) => summary.scenes.find((s) => s.position === n)!;
  const prompt = (n: number, stage: "keyframe" | "clip", extra = {}) =>
    studio.previewPrompt(scene(n).id, stage, { startAssetId: frame.id, allowUncheckedStart: true, allowNoProductReference: true, ...extra });
  return { ...ctx, project, dir, scene, prompt, frame };
}
const CHLOE_SOURCES: PromptSourceInput[] = [{ id: "commercial-pace", doc: "generation_rules", heading: "Prompt-writing principles", take: "quotes", stages: ["clip"], level: 3, elementKinds: ["character"], placement: "afterBase" }];

describe("project_config.json import", () => {
  it("reports first, then applies to the database; the file itself is not read again", async () => {
    const { studio, project } = await chloe();
    const dry = studio.importProjectConfig(project.id);
    expect(dry.applied).toBe(false);
    expect(studio.getProjectSummary(project.id).project.sceneBudgetUsd).toBeNull();
    expect(dry.changes).toContain("maxCostPerSceneUsd: none → 1.5");
    expect(dry.changes).toContain("budgetUsd: 32 (already set)");
    expect(dry.config.defaultVideoModel).toBe("ci-happywan-i2v-480p"); // "happywan" + 480p resolves to one model

    const done = studio.importProjectConfig(project.id, { apply: true });
    expect(done.applied).toBe(true);
    const view = studio.getConfig(project.id);
    expect(view).toMatchObject({ aspectRatio: "9:16", budgetUsd: 32, maxCostPerSceneUsd: 1.5, docsVersion: 2, defaultVideoModel: "ci-happywan-i2v-480p", defaultResolution: "480p", sceneCount: 10 });
    expect(view.targetDurationS).toBe(fixture.scenes.reduce((n: number, s: { durationS: number }) => n + s.durationS, 0));
  });

  it("raising a budget from the file still needs the user's words", async () => {
    const { studio, project, dir } = await chloe();
    writeFileSync(join(dir, "project_config.json"), JSON.stringify({ budget_usd: 50 }));
    expect(() => studio.importProjectConfig(project.id, { apply: true })).toThrowError(/userApproval/);
    expect(studio.getConfig(project.id).budgetUsd).toBe(32);
    studio.importProjectConfig(project.id, { apply: true, userApproval: "yes, 50 dollars" });
    expect(studio.getConfig(project.id).budgetUsd).toBe(50);
  });

  it("an unknown or ambiguous model name is an error, not a guess", async () => {
    const { studio, project, dir } = await chloe();
    writeFileSync(join(dir, "project_config.json"), JSON.stringify({ default_video_model: "nonexistent" }));
    expect(() => studio.importProjectConfig(project.id)).toThrowError(/No video model matches/);
  });
});

describe("Chloe: compiled prompts from the project's own documents", () => {
  it("clip prompts: only the scene's movement rules, no project geography, no operational rules", async () => {
    const { studio, project, prompt } = await chloe();
    studio.importProjectConfig(project.id, { apply: true });
    studio.updateProject(project.id, { config: { promptSources: CHLOE_SOURCES } });

    for (const n of [1, 2, 6, 7, 8, 10]) {
      const pv = await prompt(n, "clip");
      expect(pv.prompt, `S${n}`).toMatch(/^Start exactly from the given first frame/);
      for (const banned of ["estimate_cost", "userApproval", "maxCostUsd", "pixel", "Christian", "$32", "Big Sur", "double yellow"]) expect(pv.prompt, `S${n} ${banned}`).not.toContain(banned);
      expect(pv.compile.conflicts, `S${n}`).toEqual([]);
      expect(pv.compile.errors).toEqual([]);
    }
  });

  it("S7: every movement and continuity constraint of the scene is in the prompt", async () => {
    const { studio, project, prompt, scene } = await chloe();
    studio.importProjectConfig(project.id, { apply: true });
    const pv = await prompt(7, "clip", { model: "seedance-2-i2v" });
    for (const must of ["Locked-off camera", "viewer-left to viewer-right", "LEFT arm", "both handles", "Camera: 50mm waist-up, locked off", "camera never moves", "car never stops or slows", "door never opens", "kitten never leaves her right arm", "no third hand", "no legs in the car", "bag keeps its shape"]) {
      expect(pv.prompt, must).toContain(must);
    }
    // the bag's identity is not repeated: it comes from the first frame and the references
    expect(pv.prompt).not.toMatch(/champagne|ladybug|swivel/);
    expect(pv.elements.map((e) => e.handle).sort()).toEqual(["borsa", "donna", "gattino", "supercar"]);
    expect(pv.compile.included.map((i) => i.label)).toEqual(["anchor", "base", "end", "camera", "never", "restrictions"]);
    expect(scene(7).tags).toEqual([]);
  });

  it("S7 is reported as over the limit, with nothing cut (the old code would have sliced it)", async () => {
    const { studio, project, prompt } = await chloe();
    const pv = await prompt(7, "clip", { model: "seedance-2-i2v" });
    expect(pv.length).toBeGreaterThan(700);
    expect(pv.estimate.warnings.join(" ")).toMatch(/over the 700 limit/);
    expect(pv.prompt).toContain("no legs in the car"); // the last constraint of the list survives intact
    // the limit is a project setting: raise it and the same prompt has no warning
    studio.updateProject(project.id, { config: { clipPromptMaxChars: 1500 } });
    const ok = await prompt(7, "clip", { model: "seedance-2-i2v" });
    expect(ok.prompt).toBe(pv.prompt);
    expect(ok.compile.softLimit).toBe(1500);
    expect(ok.estimate.warnings.filter((w) => /limit/.test(w))).toEqual([]);
  });

  it("the commercial pace sentence from generation_rules is added once, and not when the scene already says it", async () => {
    const { studio, project, prompt } = await chloe();
    studio.updateProject(project.id, { config: { clipPromptMaxChars: 1500, promptSources: CHLOE_SOURCES } });
    const s8 = await prompt(8, "clip");
    expect(s8.prompt.match(/Modern, energetic commercial pace: crisp, decisive movement/g)).toHaveLength(1);
    expect(s8.compile.included.some((i) => i.sourceId === "commercial-pace")).toBe(true);
    const s1 = await prompt(1, "clip"); // the scene text already contains it
    expect(s1.prompt.match(/crisp, decisive movement/g)).toHaveLength(1);
    expect(s1.compile.duplicates).toEqual([{ dropped: "commercial-pace#1", keptIn: "base" }]);
    const s10 = await prompt(10, "clip"); // no person in the scene: not selected
    expect(s10.sources[0]).toMatchObject({ sourceId: "commercial-pace", skipped: expect.stringMatching(/no character/) });
  });

  it("keyframes still carry geography and fixed rules on the road, and not at the villa", async () => {
    const { prompt } = await chloe();
    const road = await prompt(7, "keyframe");
    expect(road.prompt).toContain("Location geography");
    expect(road.prompt).toContain("Hard rules");
    expect(road.references.map((r) => r.handle).length).toBeGreaterThanOrEqual(0);
    const villa = await prompt(1, "keyframe");
    expect(villa.prompt).not.toContain("Location geography");
    expect(villa.prompt).not.toContain("double yellow");
  });

  it("preview costs nothing and matches estimate_cost to the cent; generation still obeys the caps", async () => {
    const { studio, project, scene, provider, frame } = await chloe();
    studio.importProjectConfig(project.id, { apply: true });
    studio.updateProject(project.id, { config: { clipPromptMaxChars: 1500 } });
    const opts = { startAssetId: frame.id, allowUncheckedStart: true, allowNoProductReference: true };
    const est = await studio.estimate(scene(6).id, "clip", opts);
    const pv = await studio.previewPrompt(scene(6).id, "clip", opts);
    expect(pv.estimate).toEqual(est);
    expect(provider.submissions).toHaveLength(0);
    expect(est.totalUsd).toBeCloseTo(estimateCost(studio.models.get(est.modelId), { prompt: pv.prompt, durationS: scene(6).durationS }), 6);
    expect(est.modelId).toBe("ci-happywan-i2v-480p"); // project default
    // per-scene cap from the config: 1.5
    await expect(studio.generate(scene(6).id, "clip", { ...opts, maxCostUsd: 0.01 })).rejects.toThrowError(/exceeds the cap for this call/);
  });

  it("a prompt over the project's limit needs the user's confirmation to be sent", async () => {
    const { studio, project, scene, provider, frame } = await chloe();
    const opts = { startAssetId: frame.id, allowUncheckedStart: true, allowNoProductReference: true };
    expect(studio.getConfig(project.id).clipPromptMaxChars).toBeNull(); // default: 700
    const pv = await studio.previewPrompt(scene(6).id, "clip", opts);
    expect(pv.length).toBeGreaterThan(700);
    await expect(studio.generate(scene(6).id, "clip", opts)).rejects.toMatchObject({ code: "prompt_over_limit" });
    await expect(studio.generate(scene(6).id, "clip", { ...opts, allowLongPrompt: true })).rejects.toMatchObject({ code: "user_approval_required" });
    expect(provider.submissions).toHaveLength(0);
    const [gen] = await studio.generate(scene(6).id, "clip", { ...opts, allowLongPrompt: true, userApproval: "yes, send the long one" });
    expect(gen!.status).toBe("running");
    expect(provider.submissions).toHaveLength(1);
    // a prompt that fits is never asked about
    studio.updateScene(scene(2).id, { motionPrompt: "She sets the bag on the seat.", camera: "static", actionEnd: "bag on the seat", mustNot: ["the bag falls"] });
    expect((await studio.previewPrompt(scene(2).id, "clip", opts)).compile.overLimit).toBe(false);
  });

  it("a prompt over the model's own limit is refused with nothing sent and nothing cut", async () => {
    const { studio, scene, provider, frame } = await chloe();
    studio.updateScene(scene(6).id, { motionPrompt: "The car rolls slowly to viewer-right. ".repeat(100) });
    const opts = { model: "ci-kling-v3-i2v", startAssetId: frame.id, allowUncheckedStart: true, allowNoProductReference: true };
    const est = await studio.estimate(scene(6).id, "clip", opts);
    expect(est.warnings.join(" ")).toMatch(/BLOCKING: Prompt is \d+ characters, over the model limit of 2500/);
    await expect(studio.generate(scene(6).id, "clip", opts)).rejects.toMatchObject({ code: "prompt_too_long" });
    expect(provider.submissions).toHaveLength(0);
  });

  it("lint reports what really drifts: the 1,500-character limit and the 1.50 cap, and finds the shot list matching scenes.md", async () => {
    const { studio, project } = await chloe();
    const before = studio.lintDocs(project.id).issues;
    expect(before.find((i) => i.code === "limit_drift")!.message).toMatch(/1500-character.*limit in force is 700/);
    expect(before.find((i) => i.code === "config_drift")!.message).toMatch(/\$1\.5.*no per-scene cap/);
    expect(before.some((i) => i.code === "scene_undocumented" || i.code === "scene_orphan")).toBe(false);
    expect(before.filter((i) => i.severity === "error")).toEqual([]);
    studio.importProjectConfig(project.id, { apply: true });
    studio.updateProject(project.id, { config: { clipPromptMaxChars: 1500 } });
    const after = studio.lintDocs(project.id).issues;
    expect(after.some((i) => i.code === "limit_drift" || i.code === "config_drift")).toBe(false);
  });
});

describe("what the judges read", () => {
  it("sections listed in checkSources reach the judge, selected by scene, without repeating database rules", async () => {
    const { studio, project, scene, provider } = await chloe();
    studio.updateProject(project.id, {
      config: {
        checkSources: [
          { id: "road", doc: "bible", heading: "Permanent road and vehicle rules", take: "items", stages: ["keyframe", "clip"], level: 1, scope: ["road"], placement: "end" },
          { id: "constraints", doc: "bible", heading: "5. Permanent narrative and visual constraints", take: "items", stages: ["keyframe", "clip"], level: 1, placement: "end" },
          { id: "video-qa", doc: "generation_rules", heading: "Video validation", take: "items", stages: ["clip"], level: 3, placement: "end" },
        ],
      },
    });
    studio.repo.updateScene(scene(7).id, { tags: ["road"] });
    studio.repo.updateScene(scene(1).id, { tags: ["villa"] });
    const png = join(mkdtempSync(join(tmpdir(), "judge-")), "k.png");
    writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
    const kf = await studio.importAsset({ projectId: project.id, source: png, name: "kf" });
    const ask = async (n: number) => {
      await studio.analyze({ assetId: kf.id, sceneId: scene(n).id, waitSeconds: 1 });
      return String(provider.rawSubmissions.at(-1)!.input.prompt);
    };
    const s7 = await ask(7);
    expect(s7).toContain("Project rules:");
    expect(s7).toContain("From S5 onwards, the kitten remains in the woman's right arm");
    expect(s7).toContain("No guardrails, fences, walls or barriers"); // road scope, scene tagged road
    expect(s7.match(/drives and stops only in the right-hand lane/g)).toHaveLength(1); // the database rule, not repeated from the Bible
    expect(s7).not.toContain("Video validation"); // keyframe judge: clip-only source
    const s1 = await ask(1);
    expect(s1).toContain("From S5 onwards"); // unscoped section applies everywhere
    expect(s1).not.toContain("No guardrails, fences, walls or barriers"); // road rules do not reach the villa
  });
});

describe("documents of a project", () => {
  it("a project that uses them returns the hand-written Markdown exactly, and never rewrites it", async () => {
    const { studio, project } = await chloe();
    const text = readFileSync(join(FIX, "bible.md"), "utf8");
    expect((await studio.getBible(project.id)).markdown).toBe(text);
    expect((await studio.getDoc(project.id, "scenes")).markdown).toBe(readFileSync(join(FIX, "scenes.md"), "utf8"));
    expect((await studio.getBible(project.id)).markdown).toBe(text);
  });

  it("edits one section of one document and leaves the others alone", async () => {
    const { studio, project } = await chloe();
    const r = await studio.updateDoc(project.id, "scenes", { section: "S10. Final packshot", content: "**Narrative purpose:** A new purpose.", mode: "replace" });
    const md = (await studio.getDoc(project.id, "scenes")).markdown;
    expect(md).toContain("A new purpose.");
    expect(md).not.toContain("End with a premium product image");
    expect(md).toContain("## S9. The implied fall");
    expect(r.sections).toContain("S10. Final packshot");
    expect((await studio.getDoc(project.id, "bible")).markdown).toBe(readFileSync(join(FIX, "bible.md"), "utf8"));
  });

  it("lint flags a scene missing from scenes.md and a prompt source that points nowhere", async () => {
    const { studio, project, dir } = await chloe();
    writeFileSync(join(dir, "scenes.md"), readFileSync(join(FIX, "scenes.md"), "utf8").replace(/## S10\.[\s\S]*?\n---\n/, ""));
    studio.updateProject(project.id, { config: { promptSources: [{ id: "x", doc: "bible", heading: "No such section", take: "items", stages: ["keyframe"], level: 1, placement: "end" }] } });
    const codes = studio.lintDocs(project.id).issues.map((i) => i.code);
    expect(codes).toContain("scene_undocumented");
    expect(codes).toContain("source_missing");
  });

  it("a prompt source pointing nowhere is a warning on the estimate too, never silently ignored", async () => {
    const { studio, project, prompt } = await chloe();
    studio.updateProject(project.id, { config: { promptSources: [{ id: "x", doc: "bible", heading: "No such section", take: "items", stages: ["keyframe"], level: 1, placement: "end" }] } });
    expect((await prompt(7, "keyframe")).estimate.warnings.join(" ")).toMatch(/section "No such section" not found/);
  });

  it("legacy projects keep their behaviour: auto-block bible regenerated from the database, no compiler documents", async () => {
    const { studio } = makeStudio();
    const p = studio.createProject({ name: "Old", brief: "A brief" });
    studio.repo.updateProject(p.id, { config: {} }); // a project created before the documents existed
    const b = await studio.getBible(p.id);
    expect(b.markdown).toContain("<!-- auto:start");
    expect(b.markdown).toContain("A brief");
    expect(studio.getConfig(p.id).docsVersion).toBe(1);
    expect((await studio.updateBible(p.id, { section: "Brand", content: "Blue and gold" })).section).toBe("Blue and gold");
  });

  it("a new project is born with the three documents' skeletons and the structured config", async () => {
    const { studio } = makeStudio();
    const p = studio.createProject({ name: "Nuovo", aspectRatio: "9:16", budgetUsd: 5 });
    expect(studio.getConfig(p.id)).toMatchObject({ docsVersion: 2, budgetUsd: 5, aspectRatio: "9:16", sceneCount: 0 });
    expect((await studio.getDoc(p.id, "bible")).markdown).toContain("## 3. Characters and visual elements");
    expect((await studio.getDoc(p.id, "scenes")).markdown).toContain("## S1.");
    expect((await studio.getDoc(p.id, "generation_rules")).origin).toMatch(/shared|missing/);
  });
});
