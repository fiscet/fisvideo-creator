import { blockingLine } from "./direction.js";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { Asset, Scene, Stage } from "./domain/types.js";
import type { Studio } from "./studio.js";
import { slugify, uniqueBase } from "./util.js";

export interface ExportOptions {
  /** Folder in which to create the export folder (also accepts ~). Default: data/exports. */
  destDir?: string;
  /** Also copies the unapproved assets, into all-assets/. */
  includeAll?: boolean;
}

export interface ExportResult {
  path: string;
  files: string[];
  /** Approved or requested assets whose file is not available locally. */
  missing: string[];
}

const STAGE_LABEL: Record<Stage, string> = { keyframe: "keyframe", clip: "clip", voiceover: "voiceover", sfx: "sfx" };
const APPROVED: Record<Stage, keyof Scene> = {
  keyframe: "approvedKeyframeId",
  clip: "approvedClipId",
  voiceover: "approvedVoiceoverId",
  sfx: "approvedSfxId",
};
const KIND_DIR = { image: "images", audio: "audio", video: "video" } as const;

/**
 * Exports a project into a self-contained folder: one subfolder per scene with the approved
 * assets, a readable storyboard.md, bible.md and project.json with all metadata and costs.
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
  const root = join(parent, uniqueBase(parent, `${project.folder ?? (slugify(project.name) || "project")}-${stamp}`));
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
    const dirName = `scene-${String(scene.position).padStart(2, "0")}-${slugify(scene.title) || "untitled"}`;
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
      `## Scene ${scene.position}: ${scene.title}`,
      "",
      `- Duration: ${scene.durationS} s`,
      `- Visual: ${scene.visualPrompt}`,
      ...(scene.motionPrompt ? [`- Motion: ${scene.motionPrompt}`] : []),
      ...(scene.camera ? [`- Direction: ${scene.camera}`] : []),
      `- Shot type: ${scene.shotType} · transition: ${scene.transition}${scene.screenDirection ? ` · direction: ${scene.screenDirection}` : ""}`,
      ...(scene.actionStart ? [`- Start: ${scene.actionStart}`] : []),
      ...(scene.actionEnd ? [`- End: ${scene.actionEnd}`] : []),
      ...(Object.keys(scene.continuity).length ? [`- State at the end of the shot: ${Object.entries(scene.continuity).map(([k, v]) => `${k} = ${v}`).join("; ")}`] : []),
      ...(scene.mustNot.length ? [`- Prohibitions: ${scene.mustNot.join("; ")}`] : []),
      ...(scene.blocking?.start.length ? [`- Starting positions: ${scene.blocking.start.map(blockingLine).join("; ")}`] : []),
      ...(scene.blocking?.end.length ? [`- Ending positions: ${scene.blocking.end.map(blockingLine).join("; ")}`] : []),
      ...(scene.acting ? [`- Acting: ${scene.acting}`] : []),
      ...(scene.voiceover ? [`- Voiceover: ${scene.voiceover}`] : []),
      ...(scene.sfx ? [`- Sound effects: ${scene.sfx}`] : []),
      `- Approved assets: ${approvedNames.length ? approvedNames.join(", ") : "none"}${approvedNames.length ? ` (folder ${dirName}/)` : ""}`,
      "",
    );
  }

  if (opts.includeAll) {
    for (const asset of assets) await copyAsset(asset, join(root, "all-assets", KIND_DIR[asset.kind]), slugify(asset.name) || "asset");
  }

  const md = [
    `# ${project.name}`,
    "",
    ...(project.brief ? [project.brief, ""] : []),
    `- Format: ${project.aspectRatio}`,
    ...(project.styleNote ? [`- Style: ${project.styleNote}`] : []),
    `- Planned duration: ${summary.totalDurationS} s`,
    `- Spent: $${summary.spentUsd.toFixed(2)}${project.budgetUsd !== null ? ` of $${project.budgetUsd.toFixed(2)}` : ""}`,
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
  await writeFile(join(root, "bible.md"), bible.markdown);
  files.push(join(root, "bible.md"));

  return { path: root, files, missing };
}
