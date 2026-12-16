import { describe, expect, it } from "vitest";
import { fitSections, reviewStoryboard, shotStates } from "../src/direction.js";
import { buildJudgePrompt, combineVerdicts, parseJudgeOutput } from "../src/qa.js";
import { StudioError } from "../src/errors.js";
import type { Scene } from "../src/domain/types.js";
import { makeStudio } from "./helpers.js";

const base: Scene = {
  id: "x",
  projectId: "p",
  useGeography: true,
  tags: [],
  position: 1,
  title: "t",
  durationS: 5,
  visualPrompt: "a car on a road",
  motionPrompt: "",
  camera: "wide shot",
  voiceover: "",
  sfx: "",
  shotType: "vehicle",
  actionStart: "car parked",
  actionEnd: "car parked",
  continuity: {},
  mustNot: ["a", "b"],
  transition: "cut",
  screenDirection: null,
  blocking: null,
  acting: "",
  approvedKeyframeId: null,
  approvedClipId: null,
  approvedVoiceoverId: null,
  approvedSfxId: null,
  status: "planned",
};
const sc = (patch: Partial<Scene>): Scene => ({ ...base, ...patch });

async function setup() {
  const ctx = makeStudio({ pollsBeforeDone: 0 });
  await ctx.studio.importElements();
  const project = ctx.studio.createProject({ name: "Spot", aspectRatio: "9:16", styleNote: "film look", budgetUsd: 5 });
  ctx.studio.updateProject(project.id, { geography: "Two-lane coastal road, traffic on the right, slight downhill, left bend ahead." });
  const summary = ctx.studio.saveStoryboard(project.id, {
    scenes: [
      {
        title: "Sosta",
        durationS: 5,
        shotType: "character",
        visualPrompt: "@mila accanto a @nuvi-grande sul @prato-magico",
        motionPrompt: "@mila accarezza @nuvi-grande",
        camera: "medium shot, 35mm, static",
        actionStart: "Mila in piedi a sinistra",
        actionEnd: "Mila con la mano sul muso di Nuvi",
        continuity: { "nuvi.posizione": "a destra di Mila", "mila.mani": "libere" },
        mustNot: ["Nuvi non vola"],
      },
      {
        title: "Abbraccio",
        durationS: 5,
        shotType: "character",
        visualPrompt: "@mila abbraccia @nuvi-grande",
        motionPrompt: "Mila abbraccia Nuvi e lo stringe forte",
        camera: "close-up",
        actionStart: "Mila davanti a Nuvi",
        actionEnd: "Mila abbracciata a Nuvi",
        continuity: { "mila.mani": "attorno al collo di Nuvi" },
        transition: "continuous",
      },
    ],
  });
  return { ...ctx, project, scenes: summary.scenes };
}

describe("continuity", () => {
  it("every scene inherits the final state of the previous one and records the changes", () => {
    const states = shotStates([{ continuity: { door: "open", bag: "seat" } }, { continuity: { door: "closed" } }, { continuity: {} }]);
    expect(states[1]!.start).toEqual({ door: "open", bag: "seat" });
    expect(states[1]!.changes).toEqual([{ key: "door", from: "open", to: "closed" }]);
    expect(states[2]!.start).toEqual({ door: "closed", bag: "seat" });
    expect(states[2]!.changes).toEqual([]);
  });
});

describe("direction review", () => {
  it("flags missing geography, backward walking, unfixed doors, undescribed changes and direction flips", () => {
    const scenes = [
      sc({ position: 1, motionPrompt: "she walks backwards to the car door", continuity: { "car.door": "open" }, screenDirection: "left_to_right" }),
      sc({ position: 2, motionPrompt: "the car rolls slowly", continuity: { "car.door": "closed" }, screenDirection: "right_to_left" }),
    ];
    const { issues } = reviewStoryboard({ geography: "" }, scenes);
    const codes = issues.map((i) => `${i.scene}:${i.code}`);
    expect(codes).toContain("null:missing_geography");
    expect(codes).toContain("1:backward_motion");
    expect(codes).toContain("2:undescribed_change");
    expect(codes).toContain("2:screen_direction_flip");
    // lo stato delle portiere è fissato in continuity: nessun avviso door_state
    expect(codes).not.toContain("1:door_state");
  });

  it("asks for start and end, direction and prohibitions in action shots", () => {
    const { issues } = reviewStoryboard({ geography: "x" }, [sc({ actionStart: "", camera: "", shotType: "action", mustNot: [] })]);
    const codes = issues.map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(["missing_start_end", "missing_camera", "missing_must_not"]));
  });
});

describe("blocking, acting and new rules", () => {
  it("flags the side jump between two scenes, written emotions, sideways movement in 9:16, late contact and a weak hook", () => {
    const scenes = [
      sc({
        position: 1,
        visualPrompt: "she walks slowly out of the villa",
        motionPrompt: "she walks slowly to the car",
        blocking: { start: [], end: [{ who: "Lory", side: "left", holds: "the bag" }] },
      }),
      sc({
        position: 2,
        motionPrompt: "she looks relieved; the camera pans right",
        actionEnd: "she grabs the bag",
        transition: "continuous",
        blocking: { start: [{ who: "Lory", side: "right", holds: "the kitten" }], end: [] },
      }),
      sc({ position: 3 }),
    ];
    const { issues } = reviewStoryboard({ geography: "g", aspectRatio: "9:16" }, scenes);
    const codes = issues.map((i) => `${i.scene}:${i.code}:${i.severity}`);
    expect(codes).toContain("2:blocking_side_jump:error");
    expect(codes).toContain("2:blocking_holds_change:warning");
    expect(codes).toContain("2:emotion_words:warning");
    expect(codes).toContain("2:vertical_sideways_move:warning");
    expect(codes).toContain("2:late_contact:warning");
    expect(codes).toContain("1:weak_hook:warning");
  });

  it("asks for blocking when a scene has two characters", () => {
    const { issues } = reviewStoryboard({ geography: "g" }, [sc({})], () => null, () => 2);
    expect(issues.map((i) => i.code)).toContain("missing_blocking");
  });

  it("the clip prompt carries who is in frame, the start and end positions, the acting task and the fixed prohibitions", async () => {
    const { studio, provider, scenes } = await setup();
    studio.updateScene(scenes[0]!.id, {
      blocking: {
        camera: "from the meadow edge",
        start: [
          { who: "@mila", side: "left", depth: "near", posture: "standing" },
          { who: "@nuvi-grande", side: "right", depth: "middle" },
        ],
        end: [{ who: "@mila", side: "left", depth: "near", holds: "Nuvi's mane" }],
      },
      acting: "Mila wants Nuvi to trust her; she checks his eyes after every touch.",
    });
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    expect(provider.submissions.at(-1)!.request.prompt).toContain("In frame only: Mila, Nuvi grande");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    await studio.generate(scenes[0]!.id, "clip", { model: "h3-max-i2v-480p", allowUncheckedStart: true });
    const p = provider.submissions.at(-1)!.request.prompt!;
    // the clip starts from the keyframe: positions and geography are already in the first frame, only the movement is in the prompt
    expect(p).toMatch(/^Start exactly from the given first frame/);
    expect(p).toContain("Only Mila, Nuvi grande appear.");
    expect(p).toContain("Performance: Mila wants Nuvi to trust her");
    expect(p).toContain("free of text and logos");
    expect(p).not.toContain("Blocking in viewer coordinates");
    expect(p.length).toBeLessThanOrEqual(700);
  });

  it("the judges check the product and the image judge also receives its reference image", async () => {
    const { studio, provider, project } = await setup();
    studio.upsertElement({ handle: "borsa", name: "Borsa Chloe", kind: "prop", description: "black leather, leopard trim", images: [{ url: "https://example.com/borsa.png" }] });
    const sb = studio.saveStoryboard(project.id, {
      scenes: [{ title: "Packshot", durationS: 5, shotType: "packshot", visualPrompt: "@borsa on a stone wall", camera: "macro, slow push-in" }],
    });
    const [kf] = await studio.generate(sb.scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    await studio.analyze({ assetId: done.id, waitSeconds: 1 });
    const sent = provider.rawSubmissions.at(-1)!.input;
    expect(sent.image_urls).toHaveLength(2);
    expect(String(sent.prompt)).toContain("Hero product check: Borsa Chloe (black leather, leopard trim)");
    expect(String(sent.prompt)).toContain("image 2 = reference of Borsa Chloe");
  });

  it("the storyboard grid is a single image with one panel per scene and the elements as references", async () => {
    const { studio, provider, project } = await setup();
    const [g] = await studio.storyboardGrid(project.id);
    expect(g).toBeTruthy();
    const req = provider.submissions.at(-1)!.request;
    expect(req.prompt).toContain("storyboard sheet of 2 panels in a 2x1 grid");
    expect(req.prompt).toContain("Panel 2:");
    expect(req.prompt!.split("Reference image 1")[0]).not.toMatch(/@mila/);
    expect(req.referenceImageUrls!.length).toBeGreaterThanOrEqual(3);
    expect(req.aspectRatio).toBe("3:4");
  });
});

describe("prompts compiled from the specification", () => {
  it("the clip receives start, end, allowed changes, fixed state, prohibitions and geography", async () => {
    const { studio, provider, scenes } = await setup();
    const [kf] = await studio.generate(scenes[1]!.id, "keyframe");
    const kfPrompt = provider.submissions.at(-1)!.request.prompt!;
    expect(kfPrompt).toContain("This frame shows: Mila davanti a Nuvi");
    expect(kfPrompt).toContain("- nuvi.posizione: a destra di Mila");
    expect(kfPrompt).toContain("Location geography");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[1]!.id, "keyframe", done.id);
    await studio.generate(scenes[1]!.id, "clip", { model: "h3-max-i2v-480p", allowUncheckedStart: true });
    const p = provider.submissions.at(-1)!.request.prompt!;
    expect(p).toContain("By the end of the shot: Mila abbracciata a Nuvi");
    expect(p).not.toContain("Everything else stays");
    expect(p).not.toContain("Location geography");
    expect(p).not.toContain("Hard rules");
  });

  it("a scene in another place receives neither geography nor the project's fixed rules", async () => {
    const { studio, provider, scenes, project } = await setup();
    studio.updateProject(project.id, { invariants: ["The car stops in the right-hand lane."] });
    studio.updateScene(scenes[1]!.id, { useGeography: false });
    await studio.generate(scenes[1]!.id, "keyframe");
    const kfPrompt = provider.submissions.at(-1)!.request.prompt!;
    expect(kfPrompt).not.toContain("Location geography");
    expect(kfPrompt).not.toContain("right-hand lane");
    const checks = studio.listRules(project.id, { sceneId: scenes[1]!.id, target: "keyframe" }).checks as string[];
    expect(checks.some((c) => c.includes("right-hand lane"))).toBe(false);
  });

  it("with a prompt that is too long, drops the least important sections first", () => {
    const { prompt, dropped } = fitSections(
      [
        { label: "base", text: "A".repeat(50), priority: 0 },
        { label: "camera", text: "B".repeat(20), priority: 1 },
        { label: "geography", text: "C".repeat(100), priority: 4 },
      ],
      (t) => t,
      80,
    );
    expect(dropped).toEqual(["geography"]);
    expect(prompt).toContain("B".repeat(20));
  });

  it("Kling receives the elements as subjects and the prompt mentions them as @ElementN", async () => {
    const { studio, provider, scenes } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    await studio.generate(scenes[0]!.id, "clip", { model: "kling-v3-pro-i2v", allowUncheckedStart: true });
    const req = provider.submissions.at(-1)!.request;
    expect(req.prompt).toMatch(/\(@Element1\)/);
    expect(req.elements?.length).toBeGreaterThanOrEqual(1);
    expect(req.prompt!.length).toBeLessThanOrEqual(2500);
  });

  it("rejects the end frame with a model that does not accept it", async () => {
    const { studio, scenes } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    await expect(
      studio.generate(scenes[0]!.id, "clip", {
        model: "kling-v2-5-turbo-i2v",
        endAssetId: done.assetId!,
        allowUncheckedStart: true,
      }),
    ).rejects.toThrowError(/end frame/);
  });
});

describe("judges", () => {
  it("reads the final JSON, even after a prose analysis, and fails with medium or high problems", () => {
    const text = 'Analysis...\n```json\n{"verdict":"pass","issues":[{"t_start":0.5,"t_end":1,"category":"physics","severity":"medium","description":"door closes by itself"}]}\n```';
    const r = parseJudgeOutput(text);
    expect(r.structured).toBe(true);
    expect(r.verdict).toBe("fail");
    expect(r.issues[0]).toMatchObject({ tStart: 0.5, severity: "medium" });
    expect(parseJudgeOutput('{"verdict":"pass","issues":[{"severity":"low","description":"grain"}]}').verdict).toBe("pass");
    expect(parseJudgeOutput("### Overall Status: FAIL").verdict).toBe("fail");
    expect(parseJudgeOutput("nothing useful").verdict).toBe("unknown");
  });

  it("combines the verdicts: one fail is enough to fail", () => {
    expect(combineVerdicts([{ status: "done", verdict: "pass" }, { status: "done", verdict: "fail" }])).toBe("fail");
    expect(combineVerdicts([{ status: "done", verdict: "pass" }, { status: "running", verdict: null }])).toBe("pending");
    expect(combineVerdicts([{ status: "done", verdict: "pass" }, { status: "failed", verdict: null }])).toBe("unknown");
    expect(combineVerdicts([])).toBe("none");
  });

  it("the judge prompt comes from the shot list and respects the length limit", () => {
    const { prompt } = buildJudgePrompt(
      {
        target: "clip",
        brief: "b",
        geography: "g",
        rules: "R".repeat(9000),
        scene: sc({ motionPrompt: "the car rolls" }),
        state: { start: { door: "open" }, end: { door: "open" }, changes: [] },
      },
      { maxChars: 5000, systemInPrompt: true },
    );
    expect(prompt.length).toBeLessThanOrEqual(5000);
    expect(prompt).toContain("Intended action: the car rolls");
    expect(prompt).toContain("No state change is expected");
  });

  it("a failed keyframe cannot be approved without a waiver and blocks the clip", async () => {
    const { studio, provider, scenes, project } = await setup();
    provider.judgeReplies.set("/v1/chat/completions", {
      choices: [
        {
          message: {
            content: '```json\n{"verdict":"fail","issues":[{"severity":"high","category":"perspective","description":"kitten looks placed on the hood"}]}\n```',
          },
        },
      ],
      billing: { billed_cost_usd: "0.012000" },
    });
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    const report = await studio.analyze({ assetId: done.id, waitSeconds: 1 });
    expect(report.verdict).toBe("fail");
    expect(report.reviews[0]!.issues[0]!.description).toContain("hood");
    expect(report.costUsd).toBeCloseTo(0.012, 4);
    // the judge prompt contains the intent of the scene
    const sent = provider.rawSubmissions.at(-1)!.input;
    expect(String(sent.prompt)).toContain("FIRST FRAME of shot 1");
    expect(sent.image_urls).toHaveLength(1);

    expect(() => studio.approve(scenes[0]!.id, "keyframe", done.id)).toThrowError(StudioError);
    expect(() => studio.approve(scenes[0]!.id, "keyframe", done.id)).toThrowError(/rejected/);

    studio.approve(scenes[0]!.id, "keyframe", done.id, { overrideReason: "The user accepts the defect", userApproval: "ok, that is fine" });
    expect(studio.qaStatus(done.assetId!).verdict).toBe("overridden");
    // the spending includes the check
    expect(studio.getProjectSummary(project.id).spentUsd).toBeCloseTo(studio.models.get(studio.models.config.defaults.keyframe).pricing.usd + 0.012, 4);
  });

  it("the clip does not start from a keyframe that was approved and then failed", async () => {
    const { studio, provider, scenes } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    provider.judgeReplies.set("/v1/chat/completions", { choices: [{ message: { content: '{"verdict":"fail","issues":[]}' } }] });
    await studio.analyze({ assetId: done.id, waitSeconds: 1 });
    await expect(studio.generate(scenes[0]!.id, "clip")).rejects.toThrowError(/rejected/);
  });

  it("a clip passed by both judges passes", async () => {
    const { studio, scenes } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    expect((await studio.analyze({ assetId: done.id, waitSeconds: 1 })).verdict).toBe("pass");
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    const [clip] = await studio.generate(scenes[0]!.id, "clip");
    const clipDone = (await studio.refresh({ ids: [clip!.id] }))[0]!;
    const report = await studio.analyze({ assetId: clipDone.id, waitSeconds: 1, contactSheet: false });
    expect(report.target).toBe("clip");
    expect(report.reviews.map((r) => r.judge).sort()).toEqual(["gemini-video", "video-understanding"]);
    expect(report.verdict).toBe("pass");
    studio.approve(scenes[0]!.id, "clip", clipDone.id);
  });
});

describe("corrections", () => {
  it("if a variant is rejected after others were already sent, the error lists the ones in progress", async () => {
    const { studio, provider, scenes } = await setup();
    provider.failSubmit(2);
    try {
      await studio.generate(scenes[0]!.id, "keyframe", { count: 2 });
      expect.unreachable();
    } catch (e) {
      expect((e as StudioError).code).toBe("partial_submit");
      const running = studio.listGenerations({ sceneId: scenes[0]!.id });
      expect((e as StudioError).message).toContain(running[0]!.id);
    }
  });

  it("removes a reference image from an element", async () => {
    const { studio } = await setup();
    const el = studio.getElement("mila");
    const img = el.images[0]!;
    expect(studio.removeElementImage("mila", img.id).images.some((i) => i.id === img.id)).toBe(false);
    expect(() => studio.removeElementImage("mila", "nope")).toThrowError(/does not belong/);
  });

  it("shot-list review from the project: a continuous transition suggests chaining", async () => {
    const { studio, project } = await setup();
    const { issues, states } = studio.reviewStoryboard(project.id);
    expect(issues.map((i) => `${i.scene}:${i.code}`)).toContain("2:chain_from_previous");
    expect(states[1]!.start["nuvi.posizione"]).toBe("a destra di Mila");
  });
});
