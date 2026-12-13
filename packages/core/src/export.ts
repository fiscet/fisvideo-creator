import { blockingLine } from "./direction.js";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { Asset, Scene, Stage } from "./domain/types.js";
import type { Studio } from "./studio.js";
import { slugify, uniqueBase } from "./util.js";

export interface ExportOptions {
  /** Cartella in cui creare la cartella dell'export (anche con ~). Predefinita: data/esportazioni. */
  destDir?: string;
  /** Copia anche gli asset non approvati, in tutti-gli-asset/. */
  includeAll?: boolean;
}

export interface ExportResult {
  path: string;
  files: string[];
  /** Asset approvati o richiesti il cui file non è disponibile in locale. */
  missing: string[];
}

const STAGE_LABEL: Record<Stage, string> = { keyframe: "keyframe", clip: "clip", voiceover: "voce", sfx: "effetti" };
const APPROVED: Record<Stage, keyof Scene> = {
  keyframe: "approvedKeyframeId",
  clip: "approvedClipId",
  voiceover: "approvedVoiceoverId",
  sfx: "approvedSfxId",
};
const KIND_DIR = { image: "immagini", audio: "audio", video: "video" } as const;

/**
 * Esporta un progetto in una cartella autonoma: una sottocartella per scena con gli asset
 * approvati, storyboard.md leggibile, bibbia.md e project.json con tutti i metadati e i costi.
 */
export async function exportProject(studio: Studio, projectId: string, opts: ExportOptions = {}): Promise<ExportResult> {
  const summary = studio.getProjectSummary(projectId);
  const { project, scenes } = summary;
  const assets = studio.listAssets({ projectId });
  const byId = new Map(assets.map((a) => [a.id, a]));

  const parent = opts.destDir
    ? resolve(opts.destDir.startsWith("~/") ? join(process.env.HOME ?? "", opts.destDir.slice(2)) : opts.destDir)
    : studio.paths.exportsDir;
  await mkdir(parent, { recursive: true });
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  const root = join(parent, uniqueBase(parent, `${project.folder ?? (slugify(project.name) || "progetto")}-${stamp}`));
  await mkdir(root, { recursive: true });

  const files: string[] = [];
  const missing: string[] = [];
  const copyAsset = async (asset: Asset, destDir: string, base: string) => {
    const abs = studio.getAssetMedia(asset.id).absPath;
    if (!abs || !existsSync(abs)) {
      missing.push(`${asset.name} (${asset.id})`);
      return null;
    }
    await mkdir(destDir, { recursive: true });
    const dest = join(destDir, uniqueBase(destDir, base) + extname(abs));
    await copyFile(abs, dest);
    files.push(dest);
    return dest;
  };

  const sceneLines: string[] = [];
  for (const scene of scenes) {
    const dirName = `scena-${String(scene.position).padStart(2, "0")}-${slugify(scene.title) || "senza-titolo"}`;
    const sceneDir = join(root, dirName);
    const approvedNames: string[] = [];
    for (const stage of ["keyframe", "clip", "voiceover", "sfx"] as const) {
      const id = scene[APPROVED[stage]] as string | null;
      const asset = id ? byId.get(id) : undefined;
      if (!asset) continue;
      await copyAsset(asset, sceneDir, STAGE_LABEL[stage]);
      approvedNames.push(`${STAGE_LABEL[stage]}: ${asset.name}`);
    }
    sceneLines.push(
      `## Scena ${scene.position}: ${scene.title}`,
      "",
      `- Durata: ${scene.durationS} s`,
      `- Visivo: ${scene.visualPrompt}`,
      ...(scene.motionPrompt ? [`- Movimento: ${scene.motionPrompt}`] : []),
      ...(scene.camera ? [`- Regia: ${scene.camera}`] : []),
      `- Tipo di inquadratura: ${scene.shotType} · transizione: ${scene.transition}${scene.screenDirection ? ` · direzione: ${scene.screenDirection}` : ""}`,
      ...(scene.actionStart ? [`- Inizio: ${scene.actionStart}`] : []),
      ...(scene.actionEnd ? [`- Fine: ${scene.actionEnd}`] : []),
      ...(Object.keys(scene.continuity).length ? [`- Stato a fine inquadratura: ${Object.entries(scene.continuity).map(([k, v]) => `${k} = ${v}`).join("; ")}`] : []),
      ...(scene.mustNot.length ? [`- Divieti: ${scene.mustNot.join("; ")}`] : []),
      ...(scene.blocking?.start.length ? [`- Posizioni iniziali: ${scene.blocking.start.map(blockingLine).join("; ")}`] : []),
      ...(scene.blocking?.end.length ? [`- Posizioni finali: ${scene.blocking.end.map(blockingLine).join("; ")}`] : []),
      ...(scene.acting ? [`- Recitazione: ${scene.acting}`] : []),
      ...(scene.voiceover ? [`- Voce: ${scene.voiceover}`] : []),
      ...(scene.sfx ? [`- Effetti: ${scene.sfx}`] : []),
      `- Asset approvati: ${approvedNames.length ? approvedNames.join(", ") : "nessuno"}${approvedNames.length ? ` (cartella ${dirName}/)` : ""}`,
      "",
    );
  }

  if (opts.includeAll) {
    for (const asset of assets) await copyAsset(asset, join(root, "tutti-gli-asset", KIND_DIR[asset.kind]), slugify(asset.name) || "asset");
  }

  const md = [
    `# ${project.name}`,
    "",
    ...(project.brief ? [project.brief, ""] : []),
    `- Formato: ${project.aspectRatio}`,
    ...(project.styleNote ? [`- Stile: ${project.styleNote}`] : []),
    `- Durata prevista: ${summary.totalDurationS} s`,
    `- Spesa: $${summary.spentUsd.toFixed(2)}${project.budgetUsd !== null ? ` su $${project.budgetUsd.toFixed(2)}` : ""}`,
    "",
    ...sceneLines,
  ].join("\n");
  await writeFile(join(root, "storyboard.md"), md);
  files.push(join(root, "storyboard.md"));

  const meta = {
    exportedAt: new Date().toISOString(),
    project,
    spentUsd: summary.spentUsd,
    scenes,
    assets: assets.map((a) => ({ ...a, file: a.localPath ? basename(a.localPath) : null })),
    generations: studio.listGenerations({ projectId }).map((g) => ({
      id: g.id, assetId: g.assetId, sceneId: g.sceneId, stage: g.stage, model: g.modelId,
      status: g.status, costUsd: g.costUsd, prompt: g.prompt, createdAt: g.createdAt,
    })),
  };
  await writeFile(join(root, "project.json"), JSON.stringify(meta, null, 2));
  files.push(join(root, "project.json"));

  const bible = await studio.getBible(projectId);
  await writeFile(join(root, "bibbia.md"), bible.markdown);
  files.push(join(root, "bibbia.md"));

  return { path: root, files, missing };
}
