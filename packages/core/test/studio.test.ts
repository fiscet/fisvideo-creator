import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StudioError } from "../src/errors.js";
import { estimateCost, resolveDuration } from "../src/providers/types.js";
import { makeStudio } from "./helpers.js";

async function setup() {
  const ctx = makeStudio();
  await ctx.studio.importElements();
  const project = ctx.studio.createProject({ name: "Test", aspectRatio: "16:9", styleNote: "felt look", budgetUsd: 1 });
  const summary = ctx.studio.saveStoryboard(project.id, {
    logline: "Mila e Nuvi",
    scenes: [
      { title: "Cameretta", durationS: 4, visualPrompt: "@mila nella @cameretta tiene @nuvi-piccola", motionPrompt: "@mila solleva il peluche", voiceover: "", sfx: "" },
      { title: "Prato", durationS: 6, visualPrompt: "@mila in sella a @nuvi-grande sul @prato-magico", sfx: "vento leggero" },
    ],
  });
  return { ...ctx, project, scenes: summary.scenes };
}

describe("elements and shot list", () => {
  it("imports the 10 seed elements and rejects handles that do not exist in the shot list", async () => {
    const { studio, project } = await setup();
    expect(studio.listElements()).toHaveLength(10);
    expect(() => studio.saveStoryboard(project.id, { scenes: [{ title: "x", durationS: 3, visualPrompt: "@pippo salta" }] })).toThrowError(/@pippo/);
    try {
      studio.saveStoryboard(project.id, { scenes: [{ title: "x", durationS: 3, visualPrompt: "@pippo salta" }] });
    } catch (e) {
      expect(e).toBeInstanceOf(StudioError);
      expect((e as StudioError).message).toContain("@mila");
    }
  });

  it("the import is idempotent", async () => {
    const { studio } = await setup();
    await studio.importElements();
    expect(studio.listElements()).toHaveLength(10);
  });

  it("downloads the element images locally", async () => {
    const { studio, paths } = await setup();
    const r = await studio.cacheElementImages();
    expect(r.downloaded).toBeGreaterThanOrEqual(10);
    expect(r.failed).toHaveLength(0);
    const again = await studio.cacheElementImages();
    expect(again.downloaded).toBe(0);
    expect(existsSync(paths.dataDir)).toBe(true);
  });
});

describe("costs", () => {
  it("rounds the duration to the values allowed by the model", async () => {
    const { studio } = await setup();
    const kling = studio.models.get("kling-v2-5-turbo-i2v");
    expect(resolveDuration(kling, 4)).toBe(5);
    expect(resolveDuration(kling, 6)).toBe(10);
    expect(estimateCost(kling, { durationS: 6 })).toBeCloseTo(10 * kling.pricing.usd, 4);
  });
});

describe("production flow with a fake provider", () => {
  it("keyframe → approval → clip, with uploaded references and recorded costs", async () => {
    const { studio, provider, scenes, project } = await setup();
    const scene = scenes[0]!;

    const est = await studio.estimate(scene.id, "keyframe");
    expect(est.referenceCount).toBe(3);
    expect(est.totalUsd).toBeCloseTo(studio.models.get(studio.models.config.defaults.keyframe).pricing.usd, 4);

    const [gen] = await studio.generate(scene.id, "keyframe");
    expect(gen!.status).toBe("running");
    const sent = provider.submissions[0]!.request;
    expect(sent.prompt).toContain("Mila nella Cameretta tiene Nuvi piccola");
    expect(sent.prompt).toContain("Never:");
    expect(sent.referenceImageUrls).toHaveLength(3);

    // first poll: still running; second: completed and downloaded
    expect((await studio.refresh({ ids: [gen!.id] }))[0]!.status).toBe("running");
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(done.status).toBe("succeeded");
    expect(done.outputPath).toBeTruthy();
    expect(studio.getMedia(done.id).absPath && existsSync(studio.getMedia(done.id).absPath!)).toBe(true);

    // la clip richiede un keyframe
    await expect(studio.generate(scenes[1]!.id, "clip")).rejects.toThrowError(/keyframe/);

    expect((await studio.analyze({ assetId: done.id, waitSeconds: 1 })).verdict).toBe("pass");
    studio.approve(scene.id, "keyframe", done.id);
    const [clip] = await studio.generate(scene.id, "clip", { model: "h3-max-i2v-480p" });
    const clipReq = provider.submissions.at(-1)!.request;
    expect(clipReq.startImageUrl).toMatch(/^mock:\/\/upload\//);
    expect(clipReq.prompt).toMatch(/^Start exactly from the given first frame[^\n]*\nMila solleva il peluche\n/);
    expect(clipReq.prompt).toContain("free of text and logos");
    // the style is already in the first frame: it is not repeated in the clip prompt
    expect(clipReq.prompt).not.toContain("Style:");
    expect(clip!.modelId).toBe("h3-max-i2v-480p");

    const summary = studio.getProjectSummary(project.id);
    expect(summary.spentUsd).toBeGreaterThan(0.08);
    expect(summary.scenes[0]!.status).toBe("keyframe_approved");
  });

  it("a failed generation costs zero and does not count in the budget", async () => {
    const { studio, provider, scenes, project } = await setup();
    provider.failNext();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const failed = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.costUsd).toBe(0);
    expect(studio.getProjectSummary(project.id).spentUsd).toBe(0);
  });

  it("does not automatically use the latest successful keyframe for a clip", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    await studio.refresh({ ids: [gen!.id] });

    await expect(studio.generate(scenes[0]!.id, "clip", { allowUncheckedStart: true })).rejects.toThrowError(/approved keyframe/);
  });

  it("blocks a clip from a keyframe that is approved but not checked", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);

    await expect(studio.generate(scenes[0]!.id, "clip")).rejects.toThrowError(/passing QA check/);
  });

  it("blocks the generation if it exceeds the budget or the call cap", async () => {
    const { studio, provider, scenes, project } = await setup();
    await expect(studio.generate(scenes[0]!.id, "keyframe", { maxCostUsd: 0.01 })).rejects.toThrowError(/cap for this call/);
    studio.updateProject(project.id, { budgetUsd: 0.02 });
    await expect(studio.generate(scenes[0]!.id, "keyframe")).rejects.toThrowError(/budget exceeded/i);
    expect(provider.submissions).toHaveLength(0);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { allowOverBudget: true })).rejects.toThrowError(/userApproval/);
    const [ok] = await studio.generate(scenes[0]!.id, "keyframe", { allowOverBudget: true, userApproval: "sì, sfora pure" });
    expect(ok).toBeTruthy();
  });

  it("raising the budget or the per-scene cap requires the user's words; lowering them does not", async () => {
    const { studio, project } = await setup();
    studio.updateProject(project.id, { budgetUsd: 1 });
    expect(() => studio.updateProject(project.id, { budgetUsd: 5 })).toThrowError(/userApproval/);
    expect(studio.updateProject(project.id, { budgetUsd: 5 }, { userApproval: "portalo a 5" }).budgetUsd).toBe(5);
    expect(studio.updateProject(project.id, { budgetUsd: 4 }).budgetUsd).toBe(4);
    studio.updateProject(project.id, { sceneBudgetUsd: 0.5 });
    expect(() => studio.updateProject(project.id, { sceneBudgetUsd: null })).toThrowError(/userApproval/);
  });

  it("the per-scene cap stops endless regenerations", async () => {
    const { studio, scenes, project } = await setup();
    studio.updateProject(project.id, { sceneBudgetUsd: 0.03 });
    await studio.generate(scenes[0]!.id, "keyframe");
    await expect(studio.generate(scenes[0]!.id, "keyframe")).rejects.toThrowError(/rethink the shot/);
    await expect(studio.generate(scenes[1]!.id, "keyframe")).resolves.toHaveLength(1);
  });

  it("first use of a video model: one test at a time until the user approves one", async () => {
    const { studio, scenes } = await setup();
    for (const scene of scenes.slice(0, 2)) {
      const [kf] = await studio.generate(scene.id, "keyframe");
      const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
      const doneAgain = done.status === "succeeded" ? done : (await studio.refresh({ ids: [kf!.id] }))[0]!;
      studio.approve(scene.id, "keyframe", doneAgain.id);
    }
    const model = "h3-max-i2v-480p";
    await expect(studio.generate(scenes[0]!.id, "clip", { model, count: 2, allowUncheckedStart: true })).rejects.toThrowError(/count 1/);
    const [pilot] = await studio.generate(scenes[0]!.id, "clip", { model, allowUncheckedStart: true });
    await expect(studio.generate(scenes[1]!.id, "clip", { model, allowUncheckedStart: true })).rejects.toThrowError(/test is already waiting/);
    let p = (await studio.refresh({ ids: [pilot!.id] }))[0]!;
    if (p.status !== "succeeded") p = (await studio.refresh({ ids: [pilot!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "clip", p.id);
    await expect(studio.generate(scenes[1]!.id, "clip", { model, allowUncheckedStart: true })).resolves.toHaveLength(1);
  });

  it("voiceover and sfx use the scene text and reject scenes without text", async () => {
    const { studio, scenes } = await setup();
    await expect(studio.generate(scenes[0]!.id, "voiceover")).rejects.toThrowError(/voiceover/);
    const [sfx] = await studio.generate(scenes[1]!.id, "sfx");
    expect(sfx!.kind).toBe("sfx");
  });

  it("does not allow approving a generation that is incomplete or from another stage", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    expect(() => studio.approve(scenes[0]!.id, "keyframe", gen!.id)).toThrowError(/not complete yet/);
    await studio.refresh({ ids: [gen!.id] });
    await studio.refresh({ ids: [gen!.id] });
    expect(() => studio.approve(scenes[0]!.id, "clip", gen!.id)).toThrowError(/is of type image/);
  });
});

describe("project assets", () => {
  const png = () => {
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const file = join(dir, "luna-reference.png");
    writeFileSync(file, "png-bytes");
    return file;
  };

  it("successful generations become assets with name, origin and tags", async () => {
    const { studio, scenes, project } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    expect(studio.listAssets({ projectId: project.id })).toHaveLength(0);
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(done.assetId).toBeTruthy();
    const asset = studio.getAsset(done.assetId!);
    expect(asset).toMatchObject({ kind: "image", source: "generated", name: "S1 keyframe 1", tags: ["keyframe"], generationId: gen!.id });
    expect(asset.localPath).toBeTruthy();
    expect(studio.getAssetMedia(asset.id).mimeType).toBe("image/png");
    // a second refresh does not duplicate the asset
    await studio.refresh({ ids: [gen!.id] });
    expect(studio.listAssets({ projectId: project.id })).toHaveLength(1);
    expect(studio.getProjectSummary(project.id).assetCounts).toEqual({ image: 1, audio: 0, video: 0 });
  });

  it("imports a local file with name and description, searches it and edits it", async () => {
    const { studio, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "Luna di riferimento", description: "Luna piena sul prato", tags: ["Luna", " notte "] });
    expect(a).toMatchObject({ kind: "image", source: "upload", mime: "image/png", tags: ["luna", "notte"] });
    expect(existsSync(studio.getAssetMedia(a.id).absPath!)).toBe(true);
    expect(studio.listAssets({ projectId: project.id, query: "prato" })).toHaveLength(1);
    expect(studio.listAssets({ projectId: project.id, tag: "notte" })).toHaveLength(1);
    expect(studio.listAssets({ projectId: project.id, kind: "audio" })).toHaveLength(0);
    const renamed = await studio.updateAsset(a.id, { name: "Luna", tags: ["cielo"] });
    expect(renamed).toMatchObject({ name: "Luna", description: "Luna piena sul prato", tags: ["cielo"] });
  });

  it("imports from a URL and derives the type; rejects missing files or files of unknown type", async () => {
    const { studio, project } = await setup();
    const fromUrl = await studio.importAsset({ projectId: project.id, source: "https://example.com/media/voce.mp3" });
    expect(fromUrl).toMatchObject({ kind: "audio", name: "voce", url: "https://example.com/media/voce.mp3" });
    expect(fromUrl.localPath).toMatch(/\/audio\/voce\.mp3$/);
    await expect(studio.importAsset({ projectId: project.id, source: "/non/esiste.png" })).rejects.toThrowError(/not found/);
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const odd = join(dir, "dati.xyz");
    writeFileSync(odd, "x");
    await expect(studio.importAsset({ projectId: project.id, source: odd })).rejects.toThrowError(/kind/);
    const forced = await studio.importAsset({ projectId: project.id, source: odd, kind: "audio" });
    expect(forced.kind).toBe("audio");
  });

  it("an uploaded asset can be the keyframe of a scene and the starting point of the clip", async () => {
    const { studio, provider, scenes, project } = await setup();
    const up = await studio.importAsset({ projectId: project.id, source: png(), name: "Keyframe mio" });
    const scene = studio.approve(scenes[0]!.id, "keyframe", up.id);
    expect(scene.approvedKeyframeId).toBe(up.id);
    expect(scene.status).toBe("keyframe_approved");
    const [clip] = await studio.generate(scenes[0]!.id, "clip", { model: "h3-max-i2v-480p", allowUncheckedStart: true });
    expect(provider.submissions.at(-1)!.request.startImageUrl).toMatch(/^mock:\/\/upload\//);
    expect(clip!.params.parentAssetId).toBe(up.id);
    await studio.refresh({ ids: [clip!.id] });
    const done = (await studio.refresh({ ids: [clip!.id] }))[0]!;
    expect(studio.getAsset(done.assetId!)).toMatchObject({ kind: "video", parentAssetId: up.id });
  });

  it("startAssetId replaces the approved keyframe", async () => {
    const { studio, provider, scenes, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "A" });
    const b = await studio.importAsset({ projectId: project.id, source: png(), name: "B" });
    studio.approve(scenes[0]!.id, "keyframe", a.id);
    await studio.generate(scenes[0]!.id, "clip", { model: "h3-max-i2v-480p", startAssetId: b.id, allowUncheckedStart: true });
    expect(provider.uploads.at(-1)).toContain(studio.getAsset(b.id).localPath!.split("/").pop()!);
  });

  it("reference assets are added to the element references and to the prompt", async () => {
    const { studio, provider, scenes, project } = await setup();
    const ref = await studio.importAsset({ projectId: project.id, source: png(), name: "Luce del tramonto", description: "luce calda" });
    const est = await studio.estimate(scenes[0]!.id, "keyframe", { referenceAssetIds: [ref.id] });
    expect(est.referenceCount).toBe(4);
    await studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [ref.id] });
    const req = provider.submissions.at(-1)!.request;
    expect(req.referenceImageUrls).toHaveLength(4);
    expect(req.prompt).toContain("Reference image 4: Luce del tramonto (luce calda).");
  });

  it("rejects assets of the wrong type or from another project", async () => {
    const { studio, scenes, project } = await setup();
    const audio = await studio.importAsset({ projectId: project.id, source: png(), name: "Voce", kind: "audio" });
    expect(() => studio.approve(scenes[0]!.id, "keyframe", audio.id)).toThrowError(/is of type audio/);
    const other = studio.createProject({ name: "Altro" });
    const foreign = await studio.importAsset({ projectId: other.id, source: png(), name: "Estraneo" });
    expect(() => studio.approve(scenes[0]!.id, "keyframe", foreign.id)).toThrowError(/another project/);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [foreign.id] })).rejects.toThrowError(/another project/);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [audio.id] })).rejects.toThrowError(/image is required/);
  });

  it("an asset becomes an element image and survives a new import of the seed", async () => {
    const { studio, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "Mila di profilo" });
    const el = await studio.addAssetToElement("@mila", a.id, "sheet");
    expect(el.images).toHaveLength(2);
    const added = el.images.find((i) => i.assetId === a.id)!;
    expect(added.role).toBe("sheet");
    expect(added.localPath).toBeTruthy();
    expect(added.localPath).not.toBe(a.localPath);
    await studio.importElements();
    expect(studio.getElement("mila", project.id).images.some((i) => i.assetId === a.id)).toBe(true);
    // the image belongs to the project: the library copy does not change
    expect(studio.getElement("mila").images.some((i) => i.assetId === a.id)).toBe(false);
    const doc = await studio.importAsset({ projectId: project.id, source: png(), name: "Suono", kind: "audio" });
    await expect(studio.addAssetToElement("mila", doc.id)).rejects.toThrowError(/needs an image/);
  });

  it("deleting an asset removes the approval and deletes the uploaded file", async () => {
    const { studio, scenes, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "Da togliere" });
    studio.approve(scenes[0]!.id, "keyframe", a.id);
    const abs = studio.getAssetMedia(a.id).absPath!;
    const r = await studio.deleteAsset(a.id);
    expect(r.removedFile).toBe(true);
    expect(existsSync(abs)).toBe(false);
    expect(studio.getProjectSummary(project.id).scenes[0]!.approvedKeyframeId).toBeNull();
    expect(() => studio.getAsset(a.id)).toThrowError(/not found/);
  });

  it("voiceover and sfx are approved as audio assets", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[1]!.id, "sfx");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    const scene = studio.approve(scenes[1]!.id, "sfx", done.id);
    expect(scene.approvedSfxId).toBe(done.assetId);
  });
});

describe("project folders", () => {
  const upload = (name = "foto.png") => {
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const file = join(dir, name);
    writeFileSync(file, "bytes");
    return file;
  };

  it("creates a readable folder right away with the three subfolders and makes names unique", () => {
    const { studio, paths } = makeStudio();
    const a = studio.createProject({ name: "Il Prato Magico: città!" });
    const b = studio.createProject({ name: "il prato magico citta" });
    expect(a.folder).toBe("il-prato-magico-citta");
    expect(b.folder).toBe("il-prato-magico-citta-2");
    expect(readdirSync(join(paths.projectsDir, a.folder!)).sort()).toEqual(["audio", "bible.md", "images", "scenes.md", "video"]);
    // renaming the project does not move the folder
    expect(studio.updateProject(a.id, { name: "Altro nome" }).folder).toBe("il-prato-magico-citta");
  });

  it("files take the asset name and are split by type", async () => {
    const { studio, paths, project, scenes } = await setupWithPaths();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(done.outputPath).toBe(`projects/${project.folder}/images/s1-keyframe-1.png`);
    expect(studio.getAsset(done.assetId!).localPath).toBe(done.outputPath);

    const one = await studio.importAsset({ projectId: project.id, source: upload(), name: "Luce del tramonto" });
    const two = await studio.importAsset({ projectId: project.id, source: upload(), name: "Luce del tramonto" });
    expect(one.localPath).toBe(`projects/${project.folder}/images/luce-del-tramonto.png`);
    expect(two.localPath).toBe(`projects/${project.folder}/images/luce-del-tramonto-2.png`);
    const voice = await studio.importAsset({ projectId: project.id, source: upload("voce.mp3"), name: "Voce narrante" });
    expect(voice.localPath).toBe(`projects/${project.folder}/audio/voce-narrante.mp3`);
    expect(existsSync(join(paths.dataDir, voice.localPath!))).toBe(true);
  });

  it("renaming an asset renames the file and keeps the generation path valid", async () => {
    const { studio, paths, project, scenes } = await setupWithPaths();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    const renamed = await studio.updateAsset(done.assetId!, { name: "Cameretta di sera" });
    expect(renamed.localPath).toBe(`projects/${project.folder}/images/cameretta-di-sera.png`);
    expect(existsSync(join(paths.dataDir, renamed.localPath!))).toBe(true);
    expect(studio.getMedia(gen!.id).absPath).toBe(join(paths.dataDir, renamed.localPath!));
    // cambiare solo la descrizione non tocca il file
    const same = await studio.updateAsset(done.assetId!, { description: "x" });
    expect(same.localPath).toBe(renamed.localPath);
  });
});

describe("export_project", () => {
  it("copies the approved assets per scene, with storyboard and metadata", async () => {
    const { studio, scenes, project } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [kf!.id] });
    const kfDone = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", kfDone.id);
    const [sfx] = await studio.generate(scenes[1]!.id, "sfx");
    await studio.refresh({ ids: [sfx!.id] });
    const sfxDone = (await studio.refresh({ ids: [sfx!.id] }))[0]!;
    studio.approve(scenes[1]!.id, "sfx", sfxDone.id);
    // un asset non approvato
    const extra = join(mkdtempSync(join(tmpdir(), "fisvideo-up-")), "extra.png");
    writeFileSync(extra, "x");
    await studio.importAsset({ projectId: project.id, source: extra, name: "Scarto" });

    const dest = mkdtempSync(join(tmpdir(), "fisvideo-export-"));
    const r = await studio.exportProject(project.id, { destDir: dest });
    expect(r.missing).toEqual([]);
    expect(r.path.startsWith(dest)).toBe(true);
    expect(readdirSync(r.path).sort()).toEqual(["bible.md", "project.json", "scene-01-cameretta", "scene-02-prato", "storyboard.md"]);
    expect(readdirSync(join(r.path, "scene-01-cameretta"))).toEqual(["keyframe.png"]);
    expect(readdirSync(join(r.path, "scene-02-prato"))).toEqual(["sfx.mp3"]);
    const md = readFileSync(join(r.path, "storyboard.md"), "utf8");
    expect(md).toContain("## Scene 1: Cameretta");
    expect(md).toContain("Approved assets: keyframe: S1 keyframe 1");
    expect(md).not.toContain("\u2014");
    const meta = JSON.parse(readFileSync(join(r.path, "project.json"), "utf8"));
    expect(meta.assets).toHaveLength(3);
    expect(meta.spentUsd).toBeGreaterThan(0);

    const all = await studio.exportProject(project.id, { destDir: dest, includeAll: true });
    expect(all.path).not.toBe(r.path);
    expect(readdirSync(join(all.path, "all-assets", "images")).sort()).toEqual(["s1-keyframe-1.png", "scarto.png"]);
  });

  it("flags approved assets without a local file", async () => {
    const { studio, scenes, project } = await setup();
    const [kf] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [kf!.id] });
    const done = (await studio.refresh({ ids: [kf!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);
    unlinkSync(studio.getAssetMedia(done.assetId!).absPath!);
    const r = await studio.exportProject(project.id, { destDir: mkdtempSync(join(tmpdir(), "fisvideo-export-")) });
    expect(r.missing).toHaveLength(1);
  });
});

async function setupWithPaths() {
  const ctx = await setup();
  return { ...ctx, project: ctx.studio.getProjectSummary(ctx.project.id).project };
}
