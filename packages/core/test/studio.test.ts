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

describe("elements e scaletta", () => {
  it("importa i 10 elements del seed e rifiuta handle inesistenti nella scaletta", async () => {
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

  it("l'import è idempotente", async () => {
    const { studio } = await setup();
    await studio.importElements();
    expect(studio.listElements()).toHaveLength(10);
  });

  it("scarica le immagini degli elements in locale", async () => {
    const { studio, paths } = await setup();
    const r = await studio.cacheElementImages();
    expect(r.downloaded).toBe(10);
    expect(r.failed).toHaveLength(0);
    const again = await studio.cacheElementImages();
    expect(again.downloaded).toBe(0);
    expect(existsSync(paths.dataDir)).toBe(true);
  });
});

describe("costi", () => {
  it("arrotonda la durata ai valori ammessi dal modello", async () => {
    const { studio } = await setup();
    const kling = studio.models.get("kling-v2-5-turbo-i2v");
    expect(resolveDuration(kling, 4)).toBe(5);
    expect(resolveDuration(kling, 6)).toBe(10);
    expect(estimateCost(kling, { durationS: 6 })).toBeCloseTo(10 * kling.pricing.usd, 4);
  });
});

describe("flusso di produzione con provider finto", () => {
  it("keyframe → approvazione → clip, con riferimenti caricati e costi registrati", async () => {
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

    // prima interrogazione: ancora in corso; seconda: completata e scaricata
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
    expect(clipReq.prompt).toContain("No on-screen text or logos.");
    // lo stile è già nel primo frame: nel prompt della clip non si ripete
    expect(clipReq.prompt).not.toContain("Style:");
    expect(clip!.modelId).toBe("h3-max-i2v-480p");

    const summary = studio.getProjectSummary(project.id);
    expect(summary.spentUsd).toBeGreaterThan(0.08);
    expect(summary.scenes[0]!.status).toBe("keyframe_approved");
  });

  it("una generazione fallita costa zero e non conta nel budget", async () => {
    const { studio, provider, scenes, project } = await setup();
    provider.failNext();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const failed = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.costUsd).toBe(0);
    expect(studio.getProjectSummary(project.id).spentUsd).toBe(0);
  });

  it("non usa automaticamente l'ultimo keyframe riuscito per una clip", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    await studio.refresh({ ids: [gen!.id] });

    await expect(studio.generate(scenes[0]!.id, "clip", { allowUncheckedStart: true })).rejects.toThrowError(/keyframe approvato/);
  });

  it("blocca una clip da un keyframe approvato ma non controllato", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "keyframe", done.id);

    await expect(studio.generate(scenes[0]!.id, "clip")).rejects.toThrowError(/controllo QA passato/);
  });

  it("blocca la generazione se supera il budget o il tetto della chiamata", async () => {
    const { studio, provider, scenes, project } = await setup();
    await expect(studio.generate(scenes[0]!.id, "keyframe", { maxCostUsd: 0.01 })).rejects.toThrowError(/tetto/);
    studio.updateProject(project.id, { budgetUsd: 0.05 });
    await expect(studio.generate(scenes[0]!.id, "keyframe")).rejects.toThrowError(/Budget/);
    expect(provider.submissions).toHaveLength(0);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { allowOverBudget: true })).rejects.toThrowError(/userApproval/);
    const [ok] = await studio.generate(scenes[0]!.id, "keyframe", { allowOverBudget: true, userApproval: "sì, sfora pure" });
    expect(ok).toBeTruthy();
  });

  it("alzare budget o tetto per scena richiede le parole dell'utente; abbassarli no", async () => {
    const { studio, project } = await setup();
    studio.updateProject(project.id, { budgetUsd: 1 });
    expect(() => studio.updateProject(project.id, { budgetUsd: 5 })).toThrowError(/userApproval/);
    expect(studio.updateProject(project.id, { budgetUsd: 5 }, { userApproval: "portalo a 5" }).budgetUsd).toBe(5);
    expect(studio.updateProject(project.id, { budgetUsd: 4 }).budgetUsd).toBe(4);
    studio.updateProject(project.id, { sceneBudgetUsd: 0.5 });
    expect(() => studio.updateProject(project.id, { sceneBudgetUsd: null })).toThrowError(/userApproval/);
  });

  it("il tetto per scena ferma le rigenerazioni a oltranza", async () => {
    const { studio, scenes, project } = await setup();
    studio.updateProject(project.id, { sceneBudgetUsd: 0.1 });
    await studio.generate(scenes[0]!.id, "keyframe");
    await expect(studio.generate(scenes[0]!.id, "keyframe")).rejects.toThrowError(/ripensa l'inquadratura/);
    await expect(studio.generate(scenes[1]!.id, "keyframe")).resolves.toHaveLength(1);
  });

  it("primo uso di un modello video: una prova alla volta finché l'utente non ne approva una", async () => {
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
    await expect(studio.generate(scenes[1]!.id, "clip", { model, allowUncheckedStart: true })).rejects.toThrowError(/prova in attesa/);
    let p = (await studio.refresh({ ids: [pilot!.id] }))[0]!;
    if (p.status !== "succeeded") p = (await studio.refresh({ ids: [pilot!.id] }))[0]!;
    studio.approve(scenes[0]!.id, "clip", p.id);
    await expect(studio.generate(scenes[1]!.id, "clip", { model, allowUncheckedStart: true })).resolves.toHaveLength(1);
  });

  it("voiceover e sfx usano il testo della scena e rifiutano scene senza testo", async () => {
    const { studio, scenes } = await setup();
    await expect(studio.generate(scenes[0]!.id, "voiceover")).rejects.toThrowError(/voiceover/);
    const [sfx] = await studio.generate(scenes[1]!.id, "sfx");
    expect(sfx!.kind).toBe("sfx");
  });

  it("non permette di approvare una generazione non completata o di un'altra fase", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    expect(() => studio.approve(scenes[0]!.id, "keyframe", gen!.id)).toThrowError(/non è ancora completata/);
    await studio.refresh({ ids: [gen!.id] });
    await studio.refresh({ ids: [gen!.id] });
    expect(() => studio.approve(scenes[0]!.id, "clip", gen!.id)).toThrowError(/di tipo image/);
  });
});

describe("asset di progetto", () => {
  const png = () => {
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const file = join(dir, "luna-reference.png");
    writeFileSync(file, "png-bytes");
    return file;
  };

  it("le generazioni riuscite diventano asset con nome, provenienza e tag", async () => {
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
    // un secondo refresh non duplica l'asset
    await studio.refresh({ ids: [gen!.id] });
    expect(studio.listAssets({ projectId: project.id })).toHaveLength(1);
    expect(studio.getProjectSummary(project.id).assetCounts).toEqual({ image: 1, audio: 0, video: 0 });
  });

  it("importa un file locale con nome e descrizione, lo cerca e lo modifica", async () => {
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

  it("importa da URL e deduce il tipo; rifiuta file inesistenti o di tipo ignoto", async () => {
    const { studio, project } = await setup();
    const fromUrl = await studio.importAsset({ projectId: project.id, source: "https://example.com/media/voce.mp3" });
    expect(fromUrl).toMatchObject({ kind: "audio", name: "voce", url: "https://example.com/media/voce.mp3" });
    expect(fromUrl.localPath).toMatch(/\/audio\/voce\.mp3$/);
    await expect(studio.importAsset({ projectId: project.id, source: "/non/esiste.png" })).rejects.toThrowError(/non trovato/);
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const odd = join(dir, "dati.xyz");
    writeFileSync(odd, "x");
    await expect(studio.importAsset({ projectId: project.id, source: odd })).rejects.toThrowError(/kind/);
    const forced = await studio.importAsset({ projectId: project.id, source: odd, kind: "audio" });
    expect(forced.kind).toBe("audio");
  });

  it("un asset caricato può essere keyframe di una scena e punto di partenza della clip", async () => {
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

  it("startAssetId sostituisce il keyframe approvato", async () => {
    const { studio, provider, scenes, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "A" });
    const b = await studio.importAsset({ projectId: project.id, source: png(), name: "B" });
    studio.approve(scenes[0]!.id, "keyframe", a.id);
    await studio.generate(scenes[0]!.id, "clip", { model: "h3-max-i2v-480p", startAssetId: b.id, allowUncheckedStart: true });
    expect(provider.uploads.at(-1)).toContain(studio.getAsset(b.id).localPath!.split("/").pop()!);
  });

  it("gli asset di riferimento si aggiungono ai riferimenti degli element e al prompt", async () => {
    const { studio, provider, scenes, project } = await setup();
    const ref = await studio.importAsset({ projectId: project.id, source: png(), name: "Luce del tramonto", description: "luce calda" });
    const est = await studio.estimate(scenes[0]!.id, "keyframe", { referenceAssetIds: [ref.id] });
    expect(est.referenceCount).toBe(4);
    await studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [ref.id] });
    const req = provider.submissions.at(-1)!.request;
    expect(req.referenceImageUrls).toHaveLength(4);
    expect(req.prompt).toContain("Reference image 4: Luce del tramonto (luce calda).");
  });

  it("rifiuta asset di tipo sbagliato o di un altro progetto", async () => {
    const { studio, scenes, project } = await setup();
    const audio = await studio.importAsset({ projectId: project.id, source: png(), name: "Voce", kind: "audio" });
    expect(() => studio.approve(scenes[0]!.id, "keyframe", audio.id)).toThrowError(/di tipo audio/);
    const other = studio.createProject({ name: "Altro" });
    const foreign = await studio.importAsset({ projectId: other.id, source: png(), name: "Estraneo" });
    expect(() => studio.approve(scenes[0]!.id, "keyframe", foreign.id)).toThrowError(/altro progetto/);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [foreign.id] })).rejects.toThrowError(/altro progetto/);
    await expect(studio.generate(scenes[0]!.id, "keyframe", { referenceAssetIds: [audio.id] })).rejects.toThrowError(/serve image/);
  });

  it("un asset diventa immagine di un element e sopravvive a un nuovo import del seed", async () => {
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
    // l'immagine è del progetto: la copia in libreria non cambia
    expect(studio.getElement("mila").images.some((i) => i.assetId === a.id)).toBe(false);
    const doc = await studio.importAsset({ projectId: project.id, source: png(), name: "Suono", kind: "audio" });
    await expect(studio.addAssetToElement("mila", doc.id)).rejects.toThrowError(/immagine/);
  });

  it("eliminare un asset toglie l'approvazione e cancella il file caricato", async () => {
    const { studio, scenes, project } = await setup();
    const a = await studio.importAsset({ projectId: project.id, source: png(), name: "Da togliere" });
    studio.approve(scenes[0]!.id, "keyframe", a.id);
    const abs = studio.getAssetMedia(a.id).absPath!;
    const r = await studio.deleteAsset(a.id);
    expect(r.removedFile).toBe(true);
    expect(existsSync(abs)).toBe(false);
    expect(studio.getProjectSummary(project.id).scenes[0]!.approvedKeyframeId).toBeNull();
    expect(() => studio.getAsset(a.id)).toThrowError(/non trovato/);
  });

  it("voiceover e sfx si approvano come asset audio", async () => {
    const { studio, scenes } = await setup();
    const [gen] = await studio.generate(scenes[1]!.id, "sfx");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    const scene = studio.approve(scenes[1]!.id, "sfx", done.id);
    expect(scene.approvedSfxId).toBe(done.assetId);
  });
});

describe("cartelle dei progetti", () => {
  const upload = (name = "foto.png") => {
    const dir = mkdtempSync(join(tmpdir(), "fisvideo-up-"));
    const file = join(dir, name);
    writeFileSync(file, "bytes");
    return file;
  };

  it("crea subito una cartella leggibile con le tre sottocartelle e rende unici i nomi", () => {
    const { studio, paths } = makeStudio();
    const a = studio.createProject({ name: "Il Prato Magico: città!" });
    const b = studio.createProject({ name: "il prato magico citta" });
    expect(a.folder).toBe("il-prato-magico-citta");
    expect(b.folder).toBe("il-prato-magico-citta-2");
    expect(readdirSync(join(paths.projectsDir, a.folder!)).sort()).toEqual(["audio", "bibbia.md", "immagini", "video"]);
    // rinominare il progetto non sposta la cartella
    expect(studio.updateProject(a.id, { name: "Altro nome" }).folder).toBe("il-prato-magico-citta");
  });

  it("i file prendono il nome dell'asset e sono divisi per tipo", async () => {
    const { studio, paths, project, scenes } = await setupWithPaths();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    expect(done.outputPath).toBe(`progetti/${project.folder}/immagini/s1-keyframe-1.png`);
    expect(studio.getAsset(done.assetId!).localPath).toBe(done.outputPath);

    const one = await studio.importAsset({ projectId: project.id, source: upload(), name: "Luce del tramonto" });
    const two = await studio.importAsset({ projectId: project.id, source: upload(), name: "Luce del tramonto" });
    expect(one.localPath).toBe(`progetti/${project.folder}/immagini/luce-del-tramonto.png`);
    expect(two.localPath).toBe(`progetti/${project.folder}/immagini/luce-del-tramonto-2.png`);
    const voice = await studio.importAsset({ projectId: project.id, source: upload("voce.mp3"), name: "Voce narrante" });
    expect(voice.localPath).toBe(`progetti/${project.folder}/audio/voce-narrante.mp3`);
    expect(existsSync(join(paths.dataDir, voice.localPath!))).toBe(true);
  });

  it("rinominare un asset rinomina il file e mantiene valido il percorso della generazione", async () => {
    const { studio, paths, project, scenes } = await setupWithPaths();
    const [gen] = await studio.generate(scenes[0]!.id, "keyframe");
    await studio.refresh({ ids: [gen!.id] });
    const done = (await studio.refresh({ ids: [gen!.id] }))[0]!;
    const renamed = await studio.updateAsset(done.assetId!, { name: "Cameretta di sera" });
    expect(renamed.localPath).toBe(`progetti/${project.folder}/immagini/cameretta-di-sera.png`);
    expect(existsSync(join(paths.dataDir, renamed.localPath!))).toBe(true);
    expect(studio.getMedia(gen!.id).absPath).toBe(join(paths.dataDir, renamed.localPath!));
    // cambiare solo la descrizione non tocca il file
    const same = await studio.updateAsset(done.assetId!, { description: "x" });
    expect(same.localPath).toBe(renamed.localPath);
  });
});

describe("export_project", () => {
  it("copia gli asset approvati per scena, con storyboard e metadati", async () => {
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
    expect(readdirSync(r.path).sort()).toEqual(["bibbia.md", "project.json", "scena-01-cameretta", "scena-02-prato", "storyboard.md"]);
    expect(readdirSync(join(r.path, "scena-01-cameretta"))).toEqual(["keyframe.png"]);
    expect(readdirSync(join(r.path, "scena-02-prato"))).toEqual(["effetti.mp3"]);
    const md = readFileSync(join(r.path, "storyboard.md"), "utf8");
    expect(md).toContain("## Scena 1: Cameretta");
    expect(md).toContain("Asset approvati: keyframe: S1 keyframe 1");
    expect(md).not.toContain("\u2014");
    const meta = JSON.parse(readFileSync(join(r.path, "project.json"), "utf8"));
    expect(meta.assets).toHaveLength(3);
    expect(meta.spentUsd).toBeGreaterThan(0);

    const all = await studio.exportProject(project.id, { destDir: dest, includeAll: true });
    expect(all.path).not.toBe(r.path);
    expect(readdirSync(join(all.path, "tutti-gli-asset", "immagini")).sort()).toEqual(["s1-keyframe-1.png", "scarto.png"]);
  });

  it("segnala gli asset approvati senza file in locale", async () => {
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
