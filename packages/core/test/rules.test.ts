import { describe, expect, it } from "vitest";
import { parseJudgeOutput, buildJudgePrompt } from "../src/qa.js";
import { checkRules, loadHouseRules } from "../src/rules.js";
import { makeStudio } from "./helpers.js";

async function setup() {
  const ctx = makeStudio({ pollsBeforeDone: 0 });
  await ctx.studio.importElements();
  const project = ctx.studio.createProject({ name: "Spot auto", aspectRatio: "9:16", styleNote: "film look", budgetUsd: 5 });
  ctx.studio.upsertElement({ handle: "auto-rossa", name: "Auto rossa", kind: "prop", description: "Red convertible", images: [{ url: "https://x/car.png" }] });
  const sb = ctx.studio.saveStoryboard(project.id, {
    scenes: [
      { title: "Strada", durationS: 5, shotType: "vehicle", visualPrompt: "@auto-rossa drives on the coastal road", motionPrompt: "the car drives forward", camera: "35mm" },
      { title: "Sosta", durationS: 5, shotType: "vehicle", visualPrompt: "@auto-rossa stopped on the shoulder", motionPrompt: "the car is still", camera: "35mm" },
      { title: "Prato", durationS: 5, shotType: "landscape", visualPrompt: "@prato-magico at dawn", motionPrompt: "grass moves", camera: "wide" },
    ],
  });
  return { ...ctx, project, scenes: sb.scenes };
}

describe("regole fisse e regole di casa", () => {
  it("il file di casa è valido e ha id unici", () => {
    const { paths } = makeStudio();
    const rules = loadHouseRules(paths.rulesConfigPath!);
    expect(rules.length).toBeGreaterThan(5);
    expect(rules.some((r) => r.id === "vehicle_handedness")).toBe(true);
  });

  it("le regole del progetto e dell'element entrano nel prompt del keyframe", async () => {
    const { studio, provider, project, scenes } = await setup();
    studio.updateProject(project.id, { invariants: ["The car always stops in the right-hand lane."] });
    studio.upsertElement({ projectId: project.id, handle: "auto-rossa", name: "Auto rossa", kind: "prop", description: "Red convertible", rules: ["Left-hand drive: the steering wheel is on the LEFT seat."] });
    await studio.generate(scenes[0]!.id, "keyframe");
    const p = provider.submissions.at(-1)!.request.prompt!;
    expect(p).toContain("Hard rules, true in every frame:");
    expect(p).toContain("Auto rossa: Left-hand drive");
    expect(p).toContain("right-hand lane");
    // un aggiornamento senza rules conserva quelle salvate
    studio.upsertElement({ projectId: project.id, handle: "auto-rossa", name: "Auto rossa", kind: "prop", description: "Red convertible v2" });
    expect(studio.listRules(project.id).elements[0]!.rules[0]).toMatch(/LEFT seat/);
  });

  it("i controlli del giudice dipendono da scena e fase", async () => {
    const { studio, project, scenes } = await setup();
    const car = studio.listRules(project.id, { sceneId: scenes[0]!.id, target: "keyframe" }).checks as string[];
    expect(car.some((c: string) => /steering wheel/.test(c))).toBe(true);
    expect(car.some((c: string) => /Motion is physically plausible/.test(c))).toBe(false);
    const clip = studio.listRules(project.id, { sceneId: scenes[0]!.id, target: "clip" }).checks as string[];
    expect(clip.some((c: string) => /Motion is physically plausible/.test(c))).toBe(true);
    const meadow = studio.listRules(project.id, { sceneId: scenes[2]!.id, target: "keyframe" }).checks as string[];
    expect(meadow.some((c: string) => /steering wheel/.test(c))).toBe(false);
  });

  it("il prompt del giudice elenca i controlli obbligatori numerati", async () => {
    const { paths } = makeStudio();
    const house = loadHouseRules(paths.rulesConfigPath!);
    const scene = { shotType: "vehicle", title: "x", visualPrompt: "the car", motionPrompt: "", actionStart: "", actionEnd: "", camera: "", blocking: null } as never;
    const checks = checkRules(house, { invariants: ["Nose points downhill."] }, scene, [], "keyframe");
    const { prompt } = buildJudgePrompt({ target: "keyframe", brief: "", geography: "", invariants: checks, rules: "", scene: { ...(scene as object), position: 1, durationS: 5, mustNot: [], continuity: {} } as never, state: { start: {}, end: {}, changes: [] }, previous: null, products: [] });
    expect(prompt).toContain("Mandatory checks (each violation is severity high):");
    expect(prompt).toMatch(/\d+\. Nose points downhill\./);
  });

  it("una regola violata dal giudice boccia anche se il verdetto dice pass", () => {
    const text = '```json\n{"verdict":"pass","checks":[{"rule":"Left-hand drive","ok":false,"evidence":"wheel on the right seat"},{"rule":"No text","ok":true,"evidence":""}],"issues":[]}\n```';
    const r = parseJudgeOutput(text);
    expect(r.verdict).toBe("fail");
    expect(r.checks).toHaveLength(2);
    expect(r.issues[0]!.category).toBe("invariant");
    expect(r.issues[0]!.description).toContain("wheel on the right seat");
  });

  it("una regola non applicabile (n/a) non boccia", () => {
    const text = '```json\n{"verdict":"pass","checks":[{"rule":"Left-hand drive","ok":"n/a","evidence":"car too far"},{"rule":"No text","ok":true,"evidence":""}],"issues":[]}\n```';
    const r = parseJudgeOutput(text);
    expect(r.verdict).toBe("pass");
    expect(r.checks[0]!.ok).toBe("n/a");
  });

  it("review_storyboard avvisa: nessuna regola fissa, element ricorrente senza regole e con una sola vista", async () => {
    const { studio, project } = await setup();
    const codes = studio.reviewStoryboard(project.id).issues.map((i) => i.code);
    expect(codes).toContain("no_invariants");
    expect(codes).toContain("element_without_rules");
    expect(codes).toContain("single_view_reference");
  });
});

describe("clip predefinita", () => {
  it("è image-to-video: il keyframe è il primo frame bloccato", async () => {
    const ctx = makeStudio({ pollsBeforeDone: 0 });
    await ctx.studio.importElements();
    const project = ctx.studio.createProject({ name: "I2V", aspectRatio: "9:16", styleNote: "film", budgetUsd: 20 });
    const sb = ctx.studio.saveStoryboard(project.id, {
      scenes: [{ title: "Prato", durationS: 3, shotType: "character", visualPrompt: "@mila sul @prato-magico", motionPrompt: "@mila corre", camera: "35mm" }],
    });
    const [kf] = await ctx.studio.generate(sb.scenes[0]!.id, "keyframe");
    const done = (await ctx.studio.refresh({ ids: [kf!.id] }))[0]!;
    ctx.studio.approve(sb.scenes[0]!.id, "keyframe", done.id);
    const [clip] = await ctx.studio.generate(sb.scenes[0]!.id, "clip", { allowUncheckedStart: true });
    expect(clip!.modelId).toBe("happy-wan-i2v-480p");
    const req = ctx.provider.submissions.at(-1)!.request;
    expect(req.startImageUrl).toBeTruthy();
    expect(req.referenceImageUrls).toBeUndefined();
  });
});

describe("prodotto che cambia stato nella clip", () => {
  async function scene() {
    const ctx = makeStudio({ pollsBeforeDone: 0 });
    const project = ctx.studio.createProject({ name: "Borsa", aspectRatio: "9:16", styleNote: "film", budgetUsd: 20 });
    ctx.studio.upsertElement({ handle: "borsa-x", name: "Borsa X", kind: "prop", description: "bag", images: [{ url: "https://x/bag.png" }] });
    const sb = ctx.studio.saveStoryboard(project.id, {
      scenes: [
        {
          title: "Presa", durationS: 4, shotType: "action",
          visualPrompt: "a woman next to a car, @borsa-x on the seat", motionPrompt: "she lifts @borsa-x off the seat", camera: "35mm",
          actionStart: "bag on the seat", actionEnd: "bag in her hand", continuity: { bag: "in her left hand" },
        },
      ],
    });
    const [kf] = await ctx.studio.generate(sb.scenes[0]!.id, "keyframe");
    const done = (await ctx.studio.refresh({ ids: [kf!.id] }))[0]!;
    ctx.studio.approve(sb.scenes[0]!.id, "keyframe", done.id);
    return { ...ctx, sceneId: sb.scenes[0]!.id, kfAsset: done.assetId! };
  }

  it("blocca un modello che vede il prodotto solo nel primo frame", async () => {
    const { studio, sceneId } = await scene();
    await expect(studio.generate(sceneId, "clip", { model: "h3-max-i2v", allowUncheckedStart: true })).rejects.toThrowError(/cambia stato/);
  });

  it("passa con un ultimo frame o con un modello a riferimenti", async () => {
    const { studio, sceneId, kfAsset } = await scene();
    await expect(studio.generate(sceneId, "clip", { model: "h3-max-i2v", allowUncheckedStart: true, endAssetId: kfAsset })).resolves.toHaveLength(1);
    await expect(studio.generate(sceneId, "clip", { model: "happy-wan-r2v-480p", allowUncheckedStart: true })).resolves.toHaveLength(1);
  });
});

describe("clip reference-to-video (HappyWan su scelta esplicita)", () => {
  it("il keyframe è la prima immagine, dichiarato in apertura con la sintassi del modello", async () => {
    const ctx = makeStudio({ pollsBeforeDone: 0 });
    await ctx.studio.importElements();
    const project = ctx.studio.createProject({ name: "R2V", aspectRatio: "9:16", styleNote: "film", budgetUsd: 20 });
    const sb = ctx.studio.saveStoryboard(project.id, {
      scenes: [{ title: "Prato", durationS: 3, shotType: "character", visualPrompt: "@mila sul @prato-magico", motionPrompt: "@mila corre", camera: "35mm" }],
    });
    const [kf] = await ctx.studio.generate(sb.scenes[0]!.id, "keyframe");
    const done = (await ctx.studio.refresh({ ids: [kf!.id] }))[0]!;
    ctx.studio.approve(sb.scenes[0]!.id, "keyframe", done.id);
    const [clip] = await ctx.studio.generate(sb.scenes[0]!.id, "clip", { model: "happy-wan-r2v-480p", allowUncheckedStart: true });
    expect(clip!.modelId).toBe("happy-wan-r2v-480p");
    const req = ctx.provider.submissions.at(-1)!.request;
    expect(req.startImageUrl).toBeUndefined();
    expect(req.referenceImageUrls!.length).toBeGreaterThanOrEqual(2);
    expect(req.prompt).toMatch(/^Image 1 is the first frame of this shot/);
    expect(req.prompt).toMatch(/Mila \(Image 2\) corre/);
    expect(req.prompt).toContain("Keep Mila exactly as in Image 2");
    expect(req.prompt).not.toContain("@Image");
    expect(req.durationS).toBe(3);
  });
});

describe("risposta del giudice troncata", () => {
  it("un fail troncato resta fail con i controlli già letti", () => {
    const text = '```json\n{\n  "verdict": "fail",\n  "checks": [\n    {\n      "rule": "1",\n      "ok": true,\n      "evidence": "ok"\n    },\n    {\n      "rule": "5",\n      "ok": false,\n      "evidence": "Car has a side vent"\n    },\n    {\n      "rule": "16",\n      "ok":';
    const r = parseJudgeOutput(text);
    expect(r.verdict).toBe("fail");
    expect(r.issues.some((i) => i.description.includes("side vent"))).toBe(true);
  });
  it("un pass troncato diventa unknown", () => {
    const text = '{\n "verdict": "pass",\n "checks": [ { "rule": "1", "ok": true, "evidence": "ok" }, { "rule": "2", "ok":';
    expect(parseJudgeOutput(text).verdict).toBe("unknown");
  });
});

describe("review_storyboard: azioni che i modelli non reggono", () => {
  it("avvisa su veicolo in movimento + presa nella stessa clip e su motionPrompt troppo lunghi", async () => {
    const ctx = makeStudio({ pollsBeforeDone: 0 });
    const project = ctx.studio.createProject({ name: "Presa", aspectRatio: "9:16" });
    ctx.studio.saveStoryboard(project.id, {
      scenes: [
        { title: "Presa al volo", durationS: 4, shotType: "action", visualPrompt: "a car and a woman", motionPrompt: "The car rolls forward; she grabs the bag over the door. " + "x".repeat(700), camera: "35mm" },
      ],
    });
    const codes = ctx.studio.reviewStoryboard(project.id).issues.map((i) => i.code);
    expect(codes).toContain("moving_contact");
    expect(codes).toContain("long_motion");
  });
});
