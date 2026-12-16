import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { openDb } from "./db/client.js";
import { Repository, type AssetFilter, type ElementInput } from "./db/repository.js";
import type {
  Asset,
  AssetKind,
  Element,
  ElementImage,
  ElementKind,
  Generation,
  GenerationKind,
  Project,
  ProjectSummary,
  QaStatus,
  QaVerdict,
  Review,
  ReviewTarget,
  Scene,
  Stage,
} from "./domain/types.js";
import { blockingLine, CLIP_PROMPT_MAX, clipSections, keyframeSections, reviewStoryboard, shotStates, type DirectionIssue, type ShotState } from "./direction.js";
import { buildJudgePrompt, combineVerdicts, parseJudgeOutput, type JudgeContext } from "./qa.js";
import { contactSheet, extractFrame as ffExtractFrame, requireFfmpeg, sideBySide } from "./frames.js";
import { StudioError } from "./errors.js";
import { exportProject, type ExportOptions, type ExportResult } from "./export.js";
import { BIBLE_FILE, defaultBible, getSection, listSections, renderAutoBlock, setSection, syncAutoBlock, type BibleAutoData } from "./bible.js";
import { slugify, uniqueBase } from "./util.js";
import { defaultFetchFile, downloadTo, extFor, mimeFor, type FileFetcher } from "./media.js";
import { getPath, ModelRegistry, type JudgeConfig, type ModelConfig } from "./models.js";
import { extractMentions, pickReferences, referenceRolesForScene, renderPrompt, resolveMentions } from "./prompt.js";
import type { SceneInput } from "./db/repository.js";
import { estimateCost, resolveDuration, type GenerationRequest, type MediaProvider } from "./providers/types.js";
import { StoryboardSchema } from "./storyboard.js";
import { checkRules, loadHouseRules, promptRules, type HouseRule } from "./rules.js";
import type { StudioPaths } from "./config.js";
import { compilePrompt, type CompileResult } from "./prompt-compiler.js";
import { configView, parseProjectConfig, type ProjectConfigFull, type ProjectConfigInput, type ProjectConfigView } from "./project-config.js";
import { bibleTemplate, DOC_FILES, loadDocs, scenesTemplate, selectUnits, SHARED_RULES_FILE, writeSection, type DocKind, type ProjectDocs, type SourceReport } from "./project-docs.js";
import { planConfigImport, type ConfigImportPlan } from "./config-import.js";
import { lintDocs, type DocIssue } from "./doc-lint.js";
import { parseSections } from "./markdown-doc.js";
import { isDuplicate, type TextRef } from "./text-analysis.js";

export interface StudioDeps {
  repo: Repository;
  models: ModelRegistry;
  /** Providers by name (key = the `provider` field of the models). */
  providers: Record<string, MediaProvider>;
  paths: StudioPaths;
  fetchFile?: FileFetcher;
}

export interface GenerateOptions {
  /** Model alias (see config/models.json). */
  model?: string;
  /** Clips only: cheap draft or final version. Ignored if `model` is given. */
  quality?: "draft" | "final";
  /** Number of variants (keyframe). */
  count?: number;
  /** Voiceover voice. */
  voice?: string;
  /** Keyframe: other reference assets; with Seedance 2.5 R2V it accepts images, videos and audio. */
  referenceAssetIds?: string[];
  /** Clip: starting image asset, instead of the approved keyframe. */
  startAssetId?: string;
  /** Clip: image asset of the last frame (only models that accept it). */
  endAssetId?: string;
  /** Clip: starts from the last frame of the previous scene's approved clip (continuous shot). */
  chainFromPrevious?: boolean;
  /**
    * Explicitly allows using a starting image without a passing QA check.
    * Only for tests or references already verified outside the system.
   */
  allowUncheckedStart?: boolean;
  /**
    * Clip: allows a model that sees the product only in the first frame even if the product changes
    * state in the scene (taken, moved, revealed). Only for explicit tests.
   */
  allowNoProductReference?: boolean;
  /** Keyframe and clip: extra instructions of the user for this generation (lowest priority; conflicts with project or scene rules are reported). */
  extraInstructions?: string;
  /**
   * Clip: sends a prompt that is longer than the project's limit (700 characters by default) even though the compiler
   * could not shorten it. Needs userApproval with the user's words: a long prompt is the first suspect when a clip goes wrong.
   */
  allowLongPrompt?: boolean;
  /** Spending cap for this call. */
  maxCostUsd?: number;
  /** Allows exceeding the project budget or the scene cap. Requires userApproval. */
  allowOverBudget?: boolean;
  /**
    * The user's exact words authorizing a waiver (exceeding the budget). Never invented:
    * without a sentence from the user asking for it, the operation is not carried out.
   */
  userApproval?: string;
}

/** Outcome of a quality check (keyframe, clip or cut). */
export interface QaReport {
  batchId: string;
  target: ReviewTarget;
  assetId: string;
  sceneId: string | null;
  verdict: QaVerdict;
  costUsd: number;
  reviews: {
    id: string;
    judge: string;
    status: Review["status"];
    verdict: Review["verdict"];
    issues: Review["issues"];
    error: string | null;
  }[];
  /** Contact sheet (clip) or frames side by side (cut), for the visual check. */
  imagePath: string | null;
  notes: string[];
}

export interface Estimate {
  stage: Stage;
  modelId: string;
  count: number;
  unitCostUsd: number;
  totalUsd: number;
  pricingVerified: boolean;
  pricingNote?: string;
  referenceCount: number;
  budgetUsd: number | null;
  spentUsd: number;
  warnings: string[];
}

interface Prepared {
  scene: Scene;
  project: Project;
  model: ModelConfig;
  stage: Stage;
  kind: GenerationKind;
  prompt: string;
  /** Asset the result derives from (main reference or starting image). */
  parentAssetId: string | null;
  /** Builds the final request (may upload files: it is asynchronous). */
  buildRequest: () => Promise<GenerationRequest>;
  estimateRequest: GenerationRequest;
  referenceCount: number;
  warnings: string[];
  /** Problems that make the prompt unusable (e.g. over the model limit): generate refuses, estimate shows them. */
  errors: string[];
  /** Over the project's prompt limit after the allowed reductions. */
  overLimit?: { length: number; limit: number };
  /** How the prompt was compiled (keyframe and clip only). */
  trace?: PromptPreview["compile"] & { sources: SourceReport[]; references: PromptPreview["references"]; elements: PromptPreview["elements"] };
}

/** What `estimate_cost` shows with preview: the compiled prompt and why it is what it is. No credits are spent. */
export interface PromptPreview {
  estimate: Estimate;
  prompt: string;
  length: number;
  compile: Omit<CompileResult, "prompt">;
  /** Elements in the scene with the rules each one carries. */
  elements: { handle: string; kind: string; ruleCount: number; imageCount: number }[];
  /** Reference images, in the order they are sent. */
  references: { handle: string; role: string; imageId: string }[];
  /** promptSources entries: selected, or left out with the reason. */
  sources: SourceReport[];
  /** What exists but is not sent to the model, by design. */
  notSent: string[];
}

const ASSET_DIR: Record<AssetKind, string> = { image: "images", audio: "audio", video: "video" };

const ASSET_KIND_FOR_STAGE: Record<Stage, AssetKind> = {
  keyframe: "image",
  clip: "video",
  voiceover: "audio",
  sfx: "audio",
};

const ASSET_KIND_FOR_KIND: Record<GenerationKind, AssetKind> = {
  image: "image",
  video: "video",
  speech: "audio",
  sfx: "audio",
  music: "audio",
};

function kindFromMime(mime: string): AssetKind | null {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return null;
}

const STAGE_KIND: Record<Stage, GenerationKind> = {
  keyframe: "image",
  clip: "video",
  voiceover: "speech",
  sfx: "sfx",
};

/**
  * Application layer: the only entry point to the project logic.
  * The MCP server and a future web interface are just thin adapters on top of this class.
  * Emits the "generation" event on every state change of a generation.
 */
export class Studio extends EventEmitter {
  readonly repo: Repository;
  readonly models: ModelRegistry;
  readonly paths: StudioPaths;
  private readonly providers: Record<string, MediaProvider>;
  private readonly fetchFile: FileFetcher;

  constructor(deps: StudioDeps) {
    super();
    this.repo = deps.repo;
    this.models = deps.models;
    this.providers = deps.providers;
    this.paths = deps.paths;
    this.fetchFile = deps.fetchFile ?? defaultFetchFile;
  }

  /** Creates a Studio with an on-disk database. The caller supplies the providers. */
  static open(paths: StudioPaths, providers: Record<string, MediaProvider>, fetchFile?: FileFetcher): Studio {
    return new Studio({
      repo: new Repository(openDb(paths.dbPath)),
      models: ModelRegistry.fromFile(paths.modelsConfigPath),
      providers,
      paths,
      fetchFile,
    });
  }

  // ───────────────────────── Elements ─────────────────────────

  /**
    * Elements of a project (projectId) or, without projectId, of the library: the templates to copy
    * into projects. Each project has its own copies: editing them does not touch the other projects.
   */
  listElements(kind?: ElementKind, projectId?: string): Element[] {
    if (projectId) this.requireProject(projectId);
    return this.repo.listElements({ projectId: projectId ?? null, kind });
  }

  getElement(handle: string, projectId?: string): Element {
    const h = normalizeHandle(handle);
    if (projectId) {
      this.requireProject(projectId);
      const el = this.repo.getElementByHandle(h, projectId);
      if (!el) throw this.unknownElementError(["@" + h], false, projectId);
      return el;
    }
    const el = this.repo.getElementByHandle(h, null);
    if (!el) throw this.unknownElementError(["@" + h]);
    return el;
  }

  upsertElement(input: ElementInput): Element {
    const handle = normalizeHandle(input.handle);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(handle)) {
      throw new StudioError("invalid_input", `Invalid handle: "${input.handle}". Use lowercase letters, numbers and hyphens (e.g. nuvi-grande).`);
    }
    if (input.projectId) this.requireProject(input.projectId);
    return this.repo.upsertElement({ ...input, handle, projectId: input.projectId ?? null });
  }

  /** Copies an element from the library (or from another project) into the given project. */
  copyElement(handle: string, toProjectId: string, fromProjectId?: string): Element {
    const h = normalizeHandle(handle);
    this.requireProject(toProjectId);
    if (this.repo.getElementByHandle(h, toProjectId)) {
      throw new StudioError("invalid_input", `@${h} already exists in the project: edit it with upsert_element.`);
    }
    const src = this.repo.getElementByHandle(h, fromProjectId ?? null);
    if (!src) throw this.unknownElementError(["@" + h], false, fromProjectId);
    return this.repo.copyElement(src.id, toProjectId);
  }

  /**
    * Resolves a mention in the project. If the project does not have the element but the library does, it creates
    * a copy in the project (from then on it belongs to the project).
   */
  private lookupIn(projectId: string): (handle: string) => Element | null {
    return (handle: string) => {
      const own = this.repo.getElementByHandle(handle, projectId);
      if (own) return own;
      const lib = this.repo.getElementByHandle(handle, null);
      return lib ? this.repo.copyElement(lib.id, projectId) : null;
    };
  }

  /** Imports the elements from a JSON file (idempotent: updates the ones already present). */
  async importElements(path = this.paths.seedElementsPath, projectId?: string): Promise<{ imported: number }> {
    if (projectId) this.requireProject(projectId);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      throw new StudioError("invalid_input", `Impossibile leggere ${path}: ${(e as Error).message}`);
    }
    if (!Array.isArray(raw)) throw new StudioError("invalid_input", `${path} must contain an array of elements.`);
    let imported = 0;
    for (const item of raw as Array<Record<string, unknown>>) {
      this.upsertElement({
        projectId: projectId ?? null,
        handle: String(item.handle),
        name: String(item.name),
        kind: item.kind as ElementKind,
        description: String(item.description ?? ""),
        voiceId: (item.voiceId as string | undefined) ?? null,
        rules: Array.isArray(item.rules) ? (item.rules as unknown[]).map(String) : undefined,
        images: ((item.images as Array<{ url?: string; role?: ElementImage["role"] }>) ?? []).map((i) => ({
          url: i.url ?? null,
          role: i.role ?? "primary",
        })),
      });
      imported++;
    }
    return { imported };
  }

  /** Downloads the reference images locally, so they do not depend on external services. */
  async cacheElementImages(): Promise<{ downloaded: number; skipped: number; failed: { handle: string; error: string }[] }> {
    let downloaded = 0;
    let skipped = 0;
    const failed: { handle: string; error: string }[] = [];
    // Within a project, elements sharing a URL download the file only once.
    const byUrl = new Map<string, string>();
    const key = (el: Element, url: string) => `${el.projectId ?? ""}|${url}`;
    for (const el of this.repo.listElements({})) {
      for (const img of el.images) {
        if (img.localPath && existsSync(join(this.paths.dataDir, img.localPath))) {
          if (img.url) byUrl.set(key(el, img.url), img.localPath);
        }
      }
    }
    for (const el of this.repo.listElements({})) {
      for (const img of el.images) {
        if (img.localPath && existsSync(join(this.paths.dataDir, img.localPath))) {
          skipped++;
          continue;
        }
        if (!img.url) continue;
        const known = byUrl.get(key(el, img.url));
        if (known) {
          this.repo.setElementImageLocal(img.id, known);
          skipped++;
          continue;
        }
        try {
          const dest = await downloadTo(this.fetchFile, img.url, join(this.elementImageDir(el), `${img.position}-${img.role}`));
          this.repo.setElementImageLocal(img.id, relative(this.paths.dataDir, dest));
          byUrl.set(key(el, img.url), relative(this.paths.dataDir, dest));
          downloaded++;
        } catch (e) {
          failed.push({ handle: el.handle, error: (e as Error).message });
        }
      }
    }
    return { downloaded, skipped, failed };
  }

  // ───────────────────────── Projects and shot list ─────────────────────────

  createProject(input: { name: string; brief?: string; aspectRatio?: string; styleNote?: string; budgetUsd?: number | null; sceneBudgetUsd?: number | null }): Project {
    const project = this.repo.createProject(input);
    // The folder is created right away, with its three subfolders, so the project is visible on disk.
    for (const kind of ["image", "audio", "video"] as const) mkdirSync(this.assetDir(project, kind), { recursive: true });
    // Every project is born with its bible: synchronized settings and free sections to fill in.
    // New projects use the three documents (bible.md, scenes.md, generation_rules.md in config/) and the structured config.
    this.repo.updateProject(project.id, { config: { docsVersion: 2 } });
    const created = this.requireProject(project.id);
    writeFileSync(this.biblePath(created), bibleTemplate(created.name));
    writeFileSync(join(this.projectDir(created), DOC_FILES.scenes), scenesTemplate(created.name));
    return created;
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, "name" | "brief" | "aspectRatio" | "styleNote" | "budgetUsd" | "sceneBudgetUsd" | "geography" | "invariants">> & { config?: ProjectConfigInput },
    opts: { userApproval?: string } = {},
  ): Project {
    const current = this.requireProject(id);
    // The config is merged key by key and validated; a key set to null is removed.
    if (patch.config) {
      const merged: Record<string, unknown> = { ...current.config, ...patch.config };
      for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
      patch = { ...patch, config: parseProjectConfig(merged) };
    }
    // Raising (or removing) a spending cap is decided by the user, not by whoever generates.
    const raises = (next: number | null | undefined, now: number | null) =>
      next !== undefined && now !== null && (next === null || next > now);
    if (raises(patch.budgetUsd, current.budgetUsd)) this.requireUserApproval("Raising the project budget", opts.userApproval);
    if (raises(patch.sceneBudgetUsd, current.sceneBudgetUsd)) this.requireUserApproval("Raising the per-scene cap", opts.userApproval);
    return this.repo.updateProject(id, patch);
  }

  /** The user's words authorizing a waiver; without them, the operation stops. */
  private requireUserApproval(what: string, userApproval?: string): string {
    const words = userApproval?.trim() ?? "";
    if (words.length < 2) {
      throw new StudioError(
        "user_approval_required",
        `${what} is the user's decision: ask them and pass their exact words in userApproval. Do not decide for them.`,
      );
    }
    return words;
  }

  /**
    * Until the user has approved a clip from a model in this project, that model works
    * one test at a time: a single variant, and no new clips while a test awaits judgement.
    * This avoids launching 7 clips at once on a model that was never tried (2026-12-14).
   */
  private checkPilot(projectId: string, modelId: string, count: number): void {
    const scenes = this.repo.listScenes(projectId);
    const approvedClipIds = new Set(scenes.map((s) => s.approvedClipId).filter((x): x is string => Boolean(x)));
    const clips = this.repo.listGenerations({ projectId, stage: "clip" }).filter((g) => g.modelId === modelId);
    if (clips.some((g) => g.assetId && approvedClipIds.has(g.assetId))) return;
    if (count > 1) {
      throw new StudioError("pilot_required", `${modelId} has no approved clip in this project yet: generate a single test (count 1) and show it to the user.`);
    }
    const pending = clips.filter((g) => g.status === "running" || (g.status === "succeeded" && g.assetId && this.repo.getAsset(g.assetId)));
    if (pending.length) {
      throw new StudioError(
        "pilot_required",
        `${modelId} has no approved clip in this project yet and a test is already waiting (${pending.map((g) => g.id.slice(0, 8)).join(", ")}). ` +
          `Have the user check and approve it, or delete it if it is wrong, before launching others.`,
      );
    }
  }

  listProjects(): Project[] {
    return this.repo.listProjects();
  }

  getProjectSummary(projectId: string): ProjectSummary {
    const project = this.requireProject(projectId);
    const scenes = this.repo.listScenes(projectId);
    const spentUsd = this.repo.spentUsd(projectId);
    const assets = this.repo.listAssets({ projectId });
    return {
      project,
      assetCounts: {
        image: assets.filter((a) => a.kind === "image").length,
        audio: assets.filter((a) => a.kind === "audio").length,
        video: assets.filter((a) => a.kind === "video").length,
      },
      scenes,
      totalDurationS: scenes.reduce((sum, s) => sum + s.durationS, 0),
      overrides: this.repo.countOverrides(projectId),
      spentUsd,
      remainingUsd: project.budgetUsd === null ? null : Math.round((project.budgetUsd - spentUsd) * 10000) / 10000,
    };
  }

  // ───────────────────────── Project bible ─────────────────────────

  /** Returns the project bible (creates it if missing) after realigning the automatic block. */
  async getBible(projectId: string): Promise<{ path: string; sections: string[]; markdown: string }> {
    const project = this.requireProject(projectId);
    const path = this.biblePath(project);
    if (this.usesDocs(project)) {
      // The Bible of a project that uses the three documents is hand-written: returned exactly as it is, never regenerated.
      const md = existsSync(path) ? await readFile(path, "utf8") : "";
      return { path, sections: parseSections(md).map((x) => x.title), markdown: md };
    }
    let md = existsSync(path) ? await readFile(path, "utf8") : defaultBible(project);
    md = syncAutoBlock(md, renderAutoBlock(this.bibleAutoData(projectId)));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, md);
    return { path, sections: listSections(md), markdown: md };
  }

  /**
    * Updates the bible. With `section` it writes only that section (replace or append, creates it if missing);
    * without `section` it replaces or extends the whole document. The automatic block is always regenerated.
   */
  async updateBible(
    projectId: string,
    input: { section?: string; content: string; mode?: "replace" | "append" },
  ): Promise<{ path: string; sections: string[]; section: string | null }> {
    if (this.usesDocs(this.requireProject(projectId))) {
      const r = await this.updateDoc(projectId, "bible", input);
      return { path: r.path, sections: r.sections, section: null };
    }
    const { path, markdown } = await this.getBible(projectId);
    let md: string;
    if (input.section) md = setSection(markdown, input.section, input.content, input.mode ?? "replace");
    else if (input.mode === "append") md = `${markdown.replace(/\s*$/, "")}\n\n${input.content.trim()}\n`;
    else md = input.content;
    md = syncAutoBlock(md, renderAutoBlock(this.bibleAutoData(projectId)));
    await writeFile(path, md);
    return { path, sections: listSections(md), section: input.section ? getSection(md, input.section) : null };
  }

  /** Validates and saves the shot list, replacing the existing scenes. Checks that every @handle exists. */
  saveStoryboard(projectId: string, storyboard: unknown): ProjectSummary {
    const project = this.requireProject(projectId);
    const parsed = StoryboardSchema.safeParse(storyboard);
    if (!parsed.success) {
      throw new StudioError("invalid_input", `Invalid shot list: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    const sb = parsed.data;
    const problems: string[] = [];
    sb.scenes.forEach((s, i) => {
      const { unknown } = resolveMentions(sceneTexts(s), this.lookupIn(projectId));
      if (unknown.length) problems.push(`scene ${i + 1} ("${s.title}"): ${unknown.map((u) => "@" + u).join(", ")}`);
    });
    if (problems.length) throw this.unknownElementError(problems, true, projectId);
    this.repo.replaceScenes(projectId, sb.scenes);
    if (!project.brief && sb.logline) this.repo.updateProject(projectId, { brief: sb.logline });
    return this.getProjectSummary(projectId);
  }

  updateScene(sceneId: string, patch: Partial<SceneInput>): Scene {
    const current = this.requireScene(sceneId);
    const { unknown } = resolveMentions(sceneTexts(patch), this.lookupIn(current.projectId));
    if (unknown.length) throw this.unknownElementError(unknown.map((u) => "@" + u), false, current.projectId);
    return this.repo.updateScene(sceneId, patch);
  }

  /**
    * Direction review of the shot list: what is missing, what risks coming out badly, what does not add up
    * between scenes, plus the initial and final continuity state of every shot.
   */
  reviewStoryboard(projectId: string): { issues: DirectionIssue[]; states: (ShotState & { scene: number; title: string })[] } {
    const project = this.requireProject(projectId);
    const scenes = this.repo.listScenes(projectId);
    const result = this.directionReview(project, scenes);
    return { ...result, issues: [...result.issues, ...this.rulesReview(project, scenes)] };
  }

  /** House rules (config/rules.json), read once. */
  houseRules(): HouseRule[] {
    if (!this.houseRulesCache) this.houseRulesCache = loadHouseRules(this.paths.rulesConfigPath ?? join(this.paths.rootDir, "config", "rules.json"));
    return this.houseRulesCache;
  }
  private houseRulesCache: HouseRule[] | null = null;

  /**
    * All the rules that apply to a project: house rules, those of the mentioned elements, those of the project.
    * With sceneId: the mandatory checks the judge will run on that scene.
   */
  listRules(
    projectId: string,
    opts: { sceneId?: string; target?: "keyframe" | "clip" | "cut" } = {},
  ): { house: Pick<HouseRule, "id" | "check" | "when">[]; elements: { handle: string; rules: string[] }[]; project: string[]; checks?: string[] } {
    const project = this.requireProject(projectId);
    const scenes = this.repo.listScenes(projectId);
    const elements = [...new Map(scenes.flatMap((s) => this.sceneElements(s)).map((e) => [e.handle, e])).values()];
    const out = {
      house: this.houseRules().map((r) => ({ id: r.id, check: r.check, when: r.when })),
      elements: elements.filter((e) => e.rules.length).map((e) => ({ handle: e.handle, rules: e.rules })),
      project: project.invariants,
    };
    if (!opts.sceneId) return out;
    const scene = scenes.find((s) => s.id === opts.sceneId);
    if (!scene) throw new StudioError("not_found", `Scene not found: ${opts.sceneId}`);
    return { ...out, checks: checkRules(this.houseRules(), this.onLocation(project, scene), scene, this.sceneElements(scene), opts.target ?? "keyframe") };
  }

  /** Rule checks: project without fixed rules, recurring elements without rules or with a single view. */
  private rulesReview(project: Project, scenes: Scene[]): DirectionIssue[] {
    const issues: DirectionIssue[] = [];
    if (scenes.length >= 3 && !project.invariants.length) {
      issues.push({
        scene: null,
        severity: "warning",
        code: "no_invariants",
        message: "The project has no fixed rules: nothing prevents the driving side, lane or orientation from changing between scenes.",
        suggestion: "update_project with invariants: sentences that can be checked by eye (steering wheel side, lane and parking side, direction of the nose, side of the strap).",
      });
    }
    const uses = new Map<string, { el: Element; scenes: number[] }>();
    for (const s of scenes) for (const e of this.sceneElements(s)) {
      const u = uses.get(e.handle) ?? { el: e, scenes: [] };
      u.scenes.push(s.position);
      uses.set(e.handle, u);
    }
    for (const { el, scenes: at } of uses.values()) {
      if (at.length < 2 || (el.kind !== "prop" && el.kind !== "character")) continue;
      if (!el.rules.length) {
        issues.push({
          scene: null,
          severity: "warning",
          code: "element_without_rules",
          message: `@${el.handle} appears in ${at.length} scenes (${at.join(", ")}) without fixed rules.`,
          suggestion: `upsert_element with rules: the details that must never change (for a car the steering wheel side, for a bag the strap side and the pattern).`,
        });
      }
      if (el.kind === "prop" && el.images.length < 2) {
        issues.push({
          scene: null,
          severity: "warning",
          code: "single_view_reference",
          message: `@${el.handle} has a single reference image and is used in ${at.length} scenes: the model may mirror it or invent the side it cannot see.`,
          suggestion: "Add views from the sides the scenes frame (side, rear three-quarter, from above) with add_asset_to_element.",
        });
      }
    }
    return issues;
  }

  private directionReview(project: Project, scenes: Scene[]) {
    return reviewStoryboard(
      project,
      scenes,
      (scene) => {
        const m = this.models.get(this.clipModelId(scene, "final"));
        return { id: m.id, minS: m.input.duration?.min ?? m.input.duration?.allowed?.[0], maxS: m.input.duration?.max };
      },
      (scene) => this.sceneElements(scene).filter((e) => e.kind === "character").length,
    );
  }

  /** The project as seen from a scene: without geography or fixed rules if the scene is in another place. */
  private onLocation(project: Project, scene: Scene): Project {
    return scene.useGeography === false ? { ...project, geography: "", invariants: [] } : project;
  }

  /** Elements mentioned in the texts of a scene. */
  private sceneElements(scene: Scene): Element[] {
    return resolveMentions(sceneTexts(scene), this.lookupIn(scene.projectId)).elements;
  }

  /**
    * Cheap animatic: a single grid image with the scenes in order (one panel per scene),
    * characters and location locked by the reference images of the elements. To approve before the keyframes.
   */
  async storyboardGrid(projectId: string, opts: { sceneIds?: string[]; model?: string; maxCostUsd?: number } = {}): Promise<Generation[]> {
    const project = this.requireProject(projectId);
    const all = this.repo.listScenes(projectId);
    const scenes = opts.sceneIds?.length ? all.filter((s) => opts.sceneIds!.includes(s.id)) : all;
    if (!scenes.length) throw new StudioError("invalid_input", "No scenes to put in the grid.");
    const cols = scenes.length <= 4 ? 2 : scenes.length <= 9 ? 3 : 4;
    const rows = Math.ceil(scenes.length / cols);
    const elements = [...new Map(scenes.flatMap((s) => this.sceneElements(s)).map((e) => [e.handle, e])).values()];
    const panel = (s: Scene, i: number) => {
      const who = s.blocking?.start.length ? ` Positions: ${s.blocking.start.map(blockingLine).join("; ")}.` : "";
      const first = s.actionStart ? ` Moment: ${s.actionStart}.` : "";
      return `Panel ${i + 1}: ${s.visualPrompt}${first}${who}${s.camera ? ` Camera: ${s.camera}.` : ""}`;
    };
    const names = new Map(elements.map((e) => [e.handle, e.name]));
    const prompt = [
      `A storyboard sheet of ${scenes.length} panels in a ${cols}x${rows} grid, read left to right and top to bottom, thin white gutters, each panel in ${project.aspectRatio} format, no text, numbers or captions anywhere.`,
      "Every character, vehicle, product and location stays identical across all panels and matches its reference image exactly.",
      project.geography ? `Location geography for every panel: ${project.geography}` : "",
      scenes.map(panel).join("\n").replace(/@([a-z0-9]+(?:-[a-z0-9]+)*)/gi, (w, h: string) => names.get(h.toLowerCase()) ?? w),
    ]
      .filter(Boolean)
      .join("\n\n");
    return this.generateImage(projectId, {
      prompt,
      elementHandles: elements.map((e) => e.handle),
      aspectRatio: project.aspectRatio === "9:16" ? "3:4" : project.aspectRatio,
      includeStyle: true,
      name: "Storyboard a griglia",
      model: opts.model,
      maxCostUsd: opts.maxCostUsd,
    });
  }

  // ───────────────────────── Generazione ─────────────────────────

  async estimate(sceneId: string, stage: Stage, opts: GenerateOptions = {}): Promise<Estimate> {
    const prepared = this.prepare(sceneId, stage, opts);
    return this.toEstimate(prepared, Math.max(1, opts.count ?? 1));
  }

  /** Sends the request to the provider and immediately returns the generations "in progress". */
  async generate(sceneId: string, stage: Stage, opts: GenerateOptions = {}): Promise<Generation[]> {
    if (stage === "clip" && opts.chainFromPrevious && !opts.startAssetId) {
      // Last frame of the previous clip as the first frame of this one: the camera keeps going without jumps.
      const prev = this.previousScene(this.requireScene(sceneId));
      if (this.models.config.qa.clip.length) {
        const qa = this.qaStatus(prev.approvedClipId!);
        if (qa.verdict === "fail") {
          throw new StudioError("qa_failed", `The previous clip "${prev.title}" was rejected by the quality check: fix it before chaining the next scene.`);
        }
        if ((qa.verdict === "none" || qa.verdict === "pending") && !opts.allowUncheckedStart) {
          throw new StudioError(
            "qa_required",
            `The previous clip "${prev.title}" has no passing QA check: run analyze before using chainFromPrevious, or use allowUncheckedStart for an explicit test.`,
          );
        }
      }
      opts = { ...opts, startAssetId: (await this.extractFrame(prev.approvedClipId!, "last")).id };
    }
    const prepared = this.prepare(sceneId, stage, opts);
    if (prepared.errors.length) throw new StudioError("prompt_too_long", `${prepared.errors.join(" ")} No request sent.`);
    if (prepared.overLimit) {
      if (!opts.allowLongPrompt) {
        throw new StudioError(
          "prompt_over_limit",
          `The compiled prompt is ${prepared.overLimit.length} characters, over the ${prepared.overLimit.limit} limit of this project, and only fundamental sections are left. ` +
            `Shorten the scene text (split the action into shorter shots), or ask the user whether to send it anyway (allowLongPrompt with their words in userApproval). No request sent.`,
        );
      }
      this.requireUserApproval("Sending a prompt over the project's limit", opts.userApproval);
    }
    const count = Math.max(1, Math.min(4, opts.count ?? 1));
    const estimate = this.toEstimate(prepared, count);

    if (opts.maxCostUsd !== undefined && estimate.totalUsd > opts.maxCostUsd) {
      throw new StudioError(
        "budget_exceeded",
        `Estimated cost ${fmt(estimate.totalUsd)} exceeds the cap for this call (${fmt(opts.maxCostUsd)}). No request sent.`,
      );
    }
    if (opts.allowOverBudget) this.requireUserApproval("Exceeding the budget", opts.userApproval);
    if (prepared.project.budgetUsd !== null && !opts.allowOverBudget && estimate.spentUsd + estimate.totalUsd > prepared.project.budgetUsd) {
      throw new StudioError(
        "budget_exceeded",
        `Project budget exceeded: spent ${fmt(estimate.spentUsd)} + estimate ${fmt(estimate.totalUsd)} > budget ${fmt(prepared.project.budgetUsd)}. No request sent. Only the user can raise the budget.`,
      );
    }
    const sceneCap = prepared.project.sceneBudgetUsd;
    if (sceneCap !== null && !opts.allowOverBudget) {
      const sceneSpent = this.repo.sceneSpentUsd(prepared.scene.id);
      if (sceneSpent + estimate.totalUsd > sceneCap) {
        throw new StudioError(
          "scene_budget_exceeded",
          `Scene "${prepared.scene.title}" has already spent ${fmt(sceneSpent)} against a cap of ${fmt(sceneCap)} (estimate ${fmt(estimate.totalUsd)}). ` +
            `Do not regenerate: rethink the shot (split the action into shorter shots, change model or point of view) and ask the user whether to raise the cap.`,
        );
      }
    }
    if (stage === "clip") this.checkPilot(prepared.project.id, prepared.model.id, count);

    const provider = this.providerFor(prepared.model);
    const request = await prepared.buildRequest();
    const out: Generation[] = [];
    for (let i = 0; i < count; i++) {
      const req = { ...request, ...(request.seed !== undefined ? { seed: request.seed + i } : {}) };
      const requestId = await this.submitOrPartial(() => provider.submit(prepared.model, req), out, count);
      const gen = this.repo.insertGeneration({
        projectId: prepared.project.id,
        sceneId: prepared.scene.id,
        kind: prepared.kind,
        stage,
        provider: provider.name,
        modelId: prepared.model.id,
        prompt: prepared.prompt,
        params: { request: req, warnings: prepared.warnings, parentAssetId: prepared.parentAssetId },
        requestId,
        costUsd: estimate.unitCostUsd,
      });
      this.emit("generation", gen);
      out.push(gen);
    }
    return out;
  }

  /**
    * Free image, outside the shot list: targeted retouching of an asset (passed as the first reference)
    * or reference images for the elements. The prompt goes to the model as is: no element descriptions
    * and no style note, unless includeStyle. The elementHandles add only their images.
   */
  async generateImage(
    projectId: string,
    input: {
      prompt: string;
      referenceAssetIds?: string[];
      elementHandles?: string[];
      count?: number;
      aspectRatio?: string;
      includeStyle?: boolean;
      sceneId?: string;
      name?: string;
      model?: string;
      maxCostUsd?: number;
      allowOverBudget?: boolean;
      userApproval?: string;
    },
  ): Promise<Generation[]> {
    const project = this.requireProject(projectId);
    const scene = input.sceneId ? this.requireScene(input.sceneId) : null;
    if (scene && scene.projectId !== project.id) throw new StudioError("invalid_input", `Scene ${scene.id} belongs to another project.`);
    const model = this.models.get(input.model ?? this.models.config.defaults.keyframe);
    if (model.kind !== "image") throw new StudioError("model_error", `Model "${model.id}" does not produce images.`);
    const provider = this.providerFor(model);
    const refAssets = (input.referenceAssetIds ?? []).map((id) => this.requireAssetIn(project.id, id, "image"));
    const elements = (input.elementHandles ?? []).map((h) => {
      const el = this.lookupIn(project.id)(normalizeHandle(h));
      if (!el) throw this.unknownElementError(["@" + normalizeHandle(h)], false, project.id);
      return el;
    });
    const canRef = Boolean(model.input.referenceImages);
    if ((refAssets.length || elements.length) && !canRef) {
      throw new StudioError("model_error", `Model ${model.id} does not accept reference images.`);
    }
    const max = model.maxReferenceImages ?? 4;
    if (refAssets.length > max) throw new StudioError("invalid_input", `Too many reference assets: at most ${max} for ${model.id}.`);
    const picks = canRef ? pickReferences(elements, max - refAssets.length) : [];
    const labels = [
      ...refAssets.map((a) => a.name + (a.description ? ` (${a.description})` : "")),
      ...picks.map((p) => `${p.element.name} (@${p.element.handle})`),
    ].map((l, i) => `Reference image ${i + 1}: ${l}.`);
    const prompt = [
      input.prompt.trim(),
      input.includeStyle && project.styleNote ? `Style: ${project.styleNote}` : "",
      labels.join("\n"),
    ].filter(Boolean).join("\n\n");

    const count = Math.max(1, Math.min(4, input.count ?? 1));
    const unitCostUsd = estimateCost(model, { prompt, numImages: 1 });
    const totalUsd = Math.round(unitCostUsd * count * 10000) / 10000;
    const spentUsd = this.repo.spentUsd(project.id);
    if (input.maxCostUsd !== undefined && totalUsd > input.maxCostUsd) {
      throw new StudioError("budget_exceeded", `Estimated cost ${fmt(totalUsd)} exceeds the cap for this call (${fmt(input.maxCostUsd)}). No request sent.`);
    }
    if (input.allowOverBudget) this.requireUserApproval("Exceeding the budget", input.userApproval);
    if (project.budgetUsd !== null && !input.allowOverBudget && spentUsd + totalUsd > project.budgetUsd) {
      throw new StudioError("budget_exceeded", `Project budget exceeded: spent ${fmt(spentUsd)} + estimate ${fmt(totalUsd)} > budget ${fmt(project.budgetUsd)}. No request sent.`);
    }

    const referenceImageUrls = [
      ...(await Promise.all(refAssets.map((a) => this.hostedAsset(provider, a)))),
      ...(await Promise.all(picks.map((p) => this.hostedElementImage(provider, p.image.id)))),
    ];
    const req: GenerationRequest = { prompt, aspectRatio: input.aspectRatio ?? project.aspectRatio, numImages: 1, referenceImageUrls };
    const out: Generation[] = [];
    for (let i = 0; i < count; i++) {
      const requestId = await this.submitOrPartial(() => provider.submit(model, req), out, count);
      const gen = this.repo.insertGeneration({
        projectId: project.id,
        sceneId: scene?.id ?? null,
        kind: "image",
        stage: "keyframe",
        provider: provider.name,
        modelId: model.id,
        prompt,
        params: {
          request: req,
          warnings: [],
          parentAssetId: refAssets[0]?.id ?? null,
          freeform: true,
          assetName: input.name ? `${input.name}${count > 1 ? ` ${i + 1}` : ""}` : null,
        },
        requestId,
        costUsd: unitCostUsd,
      });
      this.emit("generation", gen);
      out.push(gen);
    }
    return out;
  }

  /** Polls the provider for the generations in progress and saves the results locally. */
  async refresh(filter: { ids?: string[]; projectId?: string; sceneId?: string } = {}): Promise<Generation[]> {
    const candidates = this.repo.listGenerations(filter);
    const result: Generation[] = [];
    for (const gen of candidates) {
      if (gen.status === "running") result.push(await this.refreshOne(gen));
      else if (gen.status === "succeeded" && !gen.outputPath && gen.outputUrl) result.push(await this.retryDownload(gen));
      else result.push(gen);
    }
    return result;
  }

  /** Like refresh, but waits (polling periodically) for up to `timeoutS` seconds. */
  async waitFor(ids: string[], timeoutS = 15, intervalMs = 2000): Promise<Generation[]> {
    const deadline = Date.now() + timeoutS * 1000;
    let gens = await this.refresh({ ids });
    while (gens.some((g) => g.status === "running") && Date.now() < deadline) {
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
      gens = await this.refresh({ ids });
    }
    return gens;
  }

  listGenerations(filter: { projectId?: string; sceneId?: string; status?: Generation["status"]; stage?: Stage } = {}): Generation[] {
    return this.repo.listGenerations(filter);
  }

  /**
    * Picks the asset of a scene for a stage. Accepts the id of an asset (generated or uploaded)
    * or that of a successful generation. A clip starts from the approved keyframe.
   */
  approve(sceneId: string, stage: Stage, id: string, opts: { overrideReason?: string; userApproval?: string } = {}): Scene {
    const scene = this.requireScene(sceneId);
    let asset = this.repo.getAsset(id);
    if (!asset) {
      const gen = this.repo.getGeneration(id);
      if (gen) {
        if (gen.sceneId !== scene.id) throw new StudioError("invalid_input", `Generation ${id} does not belong to scene ${sceneId}.`);
        if (gen.status !== "succeeded") throw new StudioError("invalid_input", `Generation ${id} is not complete yet (status: ${gen.status}).`);
        asset = this.repo.getAssetByGeneration(gen.id);
      }
    }
    if (!asset) throw new StudioError("not_found", `Asset or generation not found: ${id}`);
    if (asset.projectId !== scene.projectId) throw new StudioError("invalid_input", `Asset "${asset.name}" belongs to another project.`);
    const expected = ASSET_KIND_FOR_STAGE[stage];
    if (asset.kind !== expected) {
      throw new StudioError("invalid_input", `Asset "${asset.name}" is of type ${asset.kind}, but stage "${stage}" requires ${expected}.`);
    }
    if (stage === "keyframe" || stage === "clip") {
      // An asset rejected by the quality check does not pass, unless the user gives a justified waiver.
      const qa = this.qaStatus(asset.id);
      if ((qa.verdict === "fail" || qa.verdict === "pending") && !opts.overrideReason?.trim()) {
        const lines = qa.issues.slice(0, 6).map((i) => `- [${i.judgeId}, ${i.severity}] ${i.description}`);
        throw new StudioError(
          "qa_failed",
          qa.verdict === "pending"
            ? `The quality check of "${asset.name}" is still running: wait for the result (check_qa) before approving.`
            : `The quality check rejected "${asset.name}":\n${lines.join("\n")}\nRegenerate, or approve with overrideReason if the user accepts the defect.`,
        );
      }
      if (opts.overrideReason?.trim() && qa.verdict !== "pass") {
        const words = this.requireUserApproval("Approving against the judges' verdict", opts.userApproval);
        this.repo.insertReview({
          projectId: scene.projectId,
          sceneId: scene.id,
          assetId: asset.id,
          batchId: randomUUID(),
          target: stage,
          judgeId: "override",
          status: "done",
          verdict: "pass",
          raw: `${opts.overrideReason.trim()} | Utente: "${words}"`,
        });
      }
    }
    this.repo.setApproved(sceneId, stage, asset.id);
    return this.requireScene(sceneId);
  }

  // ───────────────────────── Quality checks ─────────────────────────

  /**
    * Launches the judges on a keyframe (image) or a clip (video), with the intent taken from the shot list.
    * Waits up to `waitSeconds` (default 40); if that is not enough, the result is read with checkQa.
   */
  async analyze(input: { assetId: string; sceneId?: string; judges?: string[]; waitSeconds?: number; contactSheet?: boolean }): Promise<QaReport> {
    const asset = this.resolveAsset(input.assetId);
    const target: ReviewTarget | null = asset.kind === "image" ? "keyframe" : asset.kind === "video" ? "clip" : null;
    if (!target) throw new StudioError("invalid_input", `The check applies to images and videos, not to ${asset.kind}.`);
    const scene = this.sceneForAsset(asset, input.sceneId);
    const project = this.requireProject(asset.projectId);
    const judges = this.judgesFor(target, input.judges);
    const ctx = await this.judgeContext(project, scene, target);
    const batchId = randomUUID();
    const notes: string[] = [];

    const sheet =
      target === "clip" && input.contactSheet !== false
        ? this.contactSheetFor(project, scene, asset).catch((e) => {
            notes.push(`Contact sheet not created: ${(e as Error).message}`);
            return null;
          })
        : Promise.resolve(null);

    for (const judge of judges) {
      if (judge.media !== asset.kind) {
        notes.push(`Judge ${judge.id} skipped: it judges ${judge.media}, not ${asset.kind}.`);
        continue;
      }
      const provider = this.providerForJudge(judge);
      // Image judges also receive the product images, to really compare them.
      const refs =
        judge.media === "image" && judge.input.mediaMode === "array"
          ? this.sceneElements(scene)
              .filter((e) => e.kind === "prop" && e.images.length)
              .slice(0, 3)
              .map((e) => ({ label: `reference of ${e.name}`, imageId: (e.images.find((i) => i.role === "primary") ?? e.images[0])!.id }))
          : [];
      const jctx = refs.length ? { ...ctx, referenceLabels: refs.map((r) => r.label) } : ctx;
      const { system, prompt } = buildJudgePrompt(jctx, { maxChars: judge.maxPromptChars, systemInPrompt: !judge.input.system });
      const costUsd = this.judgeCost(judge, asset, scene);
      try {
        const url = await this.hostedAsset(provider, asset);
        const refUrls = await Promise.all(refs.map((r) => this.hostedElementImage(provider, r.imageId)));
        const { requestId } = await provider.submitRaw(judge.endpoint, judgeInput(judge, system, prompt, [url, ...refUrls]));
        this.repo.insertReview({ projectId: project.id, sceneId: scene.id, assetId: asset.id, batchId, target, judgeId: judge.id, endpoint: judge.endpoint, requestId, prompt, status: "running", costUsd });
      } catch (e) {
        this.repo.insertReview({ projectId: project.id, sceneId: scene.id, assetId: asset.id, batchId, target, judgeId: judge.id, endpoint: judge.endpoint, prompt, status: "failed", error: (e as Error).message });
      }
    }
    await this.waitReviews(batchId, input.waitSeconds ?? 40);
    return this.qaReport(batchId, await sheet, notes);
  }

  /**
    * Checks a cut: the last frame of the approved clip of the previous scene against the first
    * frame of the approved clip of this scene. Requires ffmpeg.
   */
  async checkCut(input: { sceneId: string; judges?: string[]; waitSeconds?: number }): Promise<QaReport> {
    const scene = this.requireScene(input.sceneId);
    const prev = this.previousScene(scene);
    if (!scene.approvedClipId) throw new StudioError("invalid_input", `Scene "${scene.title}" has no approved clip.`);
    const project = this.requireProject(scene.projectId);
    const clipA = this.requireAsset(prev.approvedClipId!);
    const clipB = this.requireAsset(scene.approvedClipId);
    const ffmpeg = await requireFfmpeg();
    const dir = this.qaDir(project);
    const base = `taglio-s${prev.position}-s${scene.position}`;
    const a = await ffExtractFrame(ffmpeg, this.absPath(clipA), join(dir, `${base}-a.png`), "last");
    const b = await ffExtractFrame(ffmpeg, this.absPath(clipB), join(dir, `${base}-b.png`), "first");
    const pair = await sideBySide(ffmpeg, a, b, join(dir, `${base}.jpg`));
    const judges = this.judgesFor("cut", input.judges);
    const ctx = await this.judgeContext(project, scene, "cut");
    const batchId = randomUUID();
    const notes: string[] = [];
    for (const judge of judges) {
      if (judge.media !== "image") {
        notes.push(`Judge ${judge.id} skipped: cuts need image judges.`);
        continue;
      }
      const provider = this.providerForJudge(judge);
      const { system, prompt } = buildJudgePrompt(ctx, { maxChars: judge.maxPromptChars, systemInPrompt: !judge.input.system });
      try {
        const urls = judge.input.mediaMode === "array" ? [await provider.upload(a), await provider.upload(b)] : [await provider.upload(pair)];
        const { requestId } = await provider.submitRaw(judge.endpoint, judgeInput(judge, system, prompt, urls));
        this.repo.insertReview({ projectId: project.id, sceneId: scene.id, assetId: clipB.id, relatedAssetId: clipA.id, batchId, target: "cut", judgeId: judge.id, endpoint: judge.endpoint, requestId, prompt, status: "running", costUsd: judge.pricing.unit === "call" ? judge.pricing.usd : 0 });
      } catch (e) {
        this.repo.insertReview({ projectId: project.id, sceneId: scene.id, assetId: clipB.id, relatedAssetId: clipA.id, batchId, target: "cut", judgeId: judge.id, endpoint: judge.endpoint, prompt, status: "failed", error: (e as Error).message });
      }
    }
    await this.waitReviews(batchId, input.waitSeconds ?? 40);
    return this.qaReport(batchId, pair, notes);
  }

  /** Updates the running checks and returns the outcome of a group (batchId) or of the latest check of an asset. */
  async checkQa(input: { batchId?: string; assetId?: string; waitSeconds?: number }): Promise<QaReport> {
    let batchId = input.batchId;
    if (!batchId) {
      if (!input.assetId) throw new StudioError("invalid_input", "Indica batchId o assetId.");
      const asset = this.resolveAsset(input.assetId);
      batchId = this.repo.listReviews({ assetId: asset.id }).find((r) => r.judgeId !== "override")?.batchId;
      if (!batchId) throw new StudioError("not_found", `No quality check for "${asset.name}": run analyze.`);
    }
    await this.waitReviews(batchId, input.waitSeconds ?? 0);
    return this.qaReport(batchId, null, []);
  }

  /** Result of the latest check of an asset (keyframe or clip), taking waivers into account. */
  qaStatus(assetId: string): QaStatus {
    const reviews = this.repo.listReviews({ assetId }).filter((r) => r.target !== "cut");
    const latestJudged = reviews.find((r) => r.judgeId !== "override");
    const override = reviews.find((r) => r.judgeId === "override");
    if (!latestJudged) {
      return { assetId, verdict: override ? "overridden" : "none", batchId: null, issues: [], overrideReason: override?.raw ?? null };
    }
    const batch = reviews.filter((r) => r.batchId === latestJudged.batchId);
    const issues = batch.flatMap((r) => r.issues.filter((i) => i.severity !== "low").map((i) => ({ ...i, judgeId: r.judgeId })));
    if (override && override.createdAt >= latestJudged.createdAt) {
      return { assetId, verdict: "overridden", batchId: latestJudged.batchId, issues, overrideReason: override.raw };
    }
    return { assetId, verdict: combineVerdicts(batch), batchId: latestJudged.batchId, issues, overrideReason: null };
  }

  /** Extracts a frame from a clip and saves it as an image asset (e.g. the last one, to chain clips). */
  async extractFrame(assetId: string, at: "first" | "last" | number = "last"): Promise<Asset> {
    const video = this.resolveAsset(assetId);
    if (video.kind !== "video") throw new StudioError("invalid_input", `"${video.name}" is not a video.`);
    const ffmpeg = await requireFfmpeg();
    const project = this.requireProject(video.projectId);
    const dir = this.assetDir(project, "image");
    const label = at === "last" ? "ultimo frame" : at === "first" ? "primo frame" : `frame ${at}s`;
    const out = join(dir, `${uniqueBase(dir, slugify(`${video.name} ${label}`) || "frame")}.png`);
    await ffExtractFrame(ffmpeg, this.absPath(video), out, at);
    const asset = this.repo.insertAsset({
      projectId: project.id,
      kind: "image",
      name: `${video.name} · ${label}`,
      description: `Fotogramma estratto da "${video.name}".`,
      tags: ["frame"],
      source: "generated",
      parentAssetId: video.id,
      mime: "image/png",
      localPath: relative(this.paths.dataDir, out),
    });
    this.emit("asset", asset);
    return asset;
  }

  // ───────────────────────── Asset ─────────────────────────

  listAssets(filter: AssetFilter = {}): Asset[] {
    if (filter.projectId) this.requireProject(filter.projectId);
    return this.repo.listAssets(filter);
  }

  getAsset(id: string): Asset {
    return this.requireAsset(id);
  }

  /** Adds a local file or a URL to the project. The file is copied into the project folder. */
  async importAsset(input: {
    projectId: string;
    /** Path of a file on the computer (also with ~) or an http(s) URL. */
    source: string;
    name?: string;
    description?: string;
    tags?: string[];
    /** If omitted, it is derived from the file type. */
    kind?: AssetKind;
  }): Promise<Asset> {
    const project = this.requireProject(input.projectId);
    const isUrl = /^https?:\/\//i.test(input.source);
    let ext: string;
    let mime: string;
    let defaultName: string;
    let data: Uint8Array | null = null;
    let src = "";
    if (isUrl) {
      const file = await this.fetchFile(input.source);
      data = file.data;
      ext = extFor(input.source, file.contentType);
      const declared = file.contentType?.split(";")[0]?.trim().toLowerCase();
      mime = declared && declared !== "application/octet-stream" ? declared : mimeFor(`x${ext}`);
      const pathname = new URL(input.source).pathname;
      defaultName = basename(pathname, extname(pathname)) || "asset";
    } else {
      src = resolve(input.source.startsWith("~/") ? join(process.env.HOME ?? "", input.source.slice(2)) : input.source);
      let st;
      try {
        st = await stat(src);
      } catch {
        throw new StudioError("not_found", `File not found: ${src}`);
      }
      if (!st.isFile()) throw new StudioError("invalid_input", `${src} is not a file.`);
      ext = extname(src).toLowerCase() || ".bin";
      mime = mimeFor(`x${ext}`);
      defaultName = basename(src, extname(src));
    }
    const kind = input.kind ?? kindFromMime(mime);
    if (!kind) {
      throw new StudioError("invalid_input", `Cannot tell whether the file is an image, audio or video (${mime}). Give the type with the kind field.`);
    }
    const name = input.name?.trim() || defaultName;
    const dir = this.assetDir(project, kind);
    await mkdir(dir, { recursive: true });
    const dest = join(dir, uniqueBase(dir, slugify(name) || "asset") + ext);
    if (data) await writeFile(dest, data);
    else await copyFile(src, dest);
    const asset = this.repo.insertAsset({
      projectId: project.id,
      kind,
      name,
      description: input.description,
      tags: input.tags,
      source: "upload",
      mime,
      localPath: relative(this.paths.dataDir, dest),
      url: isUrl ? input.source : null,
    });
    this.emit("asset", asset);
    return asset;
  }

  /** Changes name, description or tags. If the name changes, the file is renamed too. */
  async updateAsset(id: string, patch: { name?: string; description?: string; tags?: string[] }): Promise<Asset> {
    const before = this.requireAsset(id);
    if (patch.name !== undefined && !patch.name.trim()) throw new StudioError("invalid_input", "The name cannot be empty.");
    const name = patch.name?.trim();
    let asset = this.repo.updateAsset(id, {
      ...(name !== undefined ? { name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    });
    if (name !== undefined && name !== before.name) asset = await this.renameAssetFile(asset);
    this.emit("asset", asset);
    return asset;
  }

  /** Aligns the file name with the asset name. Does nothing if the file is missing or the name is already right. */
  private async renameAssetFile(asset: Asset): Promise<Asset> {
    if (!asset.localPath) return asset;
    const abs = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
    if (!existsSync(abs)) return asset;
    const wanted = slugify(asset.name);
    const ext = extname(abs);
    const current = basename(abs, ext);
    if (!wanted || current === wanted || new RegExp(`^${wanted}-\\d+$`).test(current)) return asset;
    const dir = dirname(abs);
    const target = join(dir, uniqueBase(dir, wanted) + ext);
    await rename(abs, target);
    const newRel = relative(this.paths.dataDir, target);
    if (asset.generationId) {
      const gen = this.repo.getGeneration(asset.generationId);
      if (gen && gen.outputPath === asset.localPath) this.repo.updateGeneration(gen.id, { outputPath: newRel });
    }
    return this.repo.updateAsset(asset.id, { localPath: newRel });
  }

  /**
    * Removes the asset from the project and from the scene approvals. The uploaded file is deleted;
    * the generated one stays, because it belongs to the generation (cost history).
   */
  async deleteAsset(id: string): Promise<{ deleted: true; removedFile: boolean }> {
    const asset = this.requireAsset(id);
    this.repo.clearApprovals(id);
    this.repo.deleteAsset(id);
    let removedFile = false;
    if (asset.source === "upload" && asset.localPath) {
      removedFile = await unlink(join(this.paths.dataDir, asset.localPath)).then(() => true, () => false);
    }
    return { deleted: true, removedFile };
  }

  /** Element that owns the image, checking that it is the one given by the handle. */
  private elementOfImage(handle: string, imageId: string): Element {
    const h = normalizeHandle(handle);
    const element = this.repo.getElementByImage(imageId);
    if (!element || element.handle !== h) {
      throw new StudioError("not_found", `Image ${imageId} does not belong to @${h}.`);
    }
    return element;
  }

  /** Removes a reference image from an element (e.g. a wrong view that confuses the model). */
  removeElementImage(handle: string, imageId: string): Element {
    const element = this.elementOfImage(handle, imageId);
    this.repo.deleteElementImage(imageId);
    return this.repo.getElementById(element.id)!;
  }

  /** Updates the semantic role of a reference without replacing the file. */
  updateElementImageRole(handle: string, imageId: string, role: ElementImage["role"]): Element {
    const element = this.elementOfImage(handle, imageId);
    this.repo.updateElementImageRole(element.id, imageId, role);
    return this.repo.getElementById(element.id)!;
  }

  /** Uses a project image as the reference of that project's element. The file is copied. */
  async addAssetToElement(handle: string, assetId: string, role: ElementImage["role"] = "extra"): Promise<Element> {
    const asset = this.requireAsset(assetId);
    const h = normalizeHandle(handle);
    const element = this.lookupIn(asset.projectId)(h);
    if (!element) throw this.unknownElementError(["@" + h], false, asset.projectId);
    if (asset.kind !== "image") throw new StudioError("invalid_input", `Asset "${asset.name}" is of type ${asset.kind}: an element needs an image.`);
    let localPath: string | null = null;
    if (asset.localPath && existsSync(join(this.paths.dataDir, asset.localPath))) {
      const dir = this.elementImageDir(element);
      const dest = join(dir, `asset-${randomUUID()}${extname(asset.localPath) || ".png"}`);
      await mkdir(dir, { recursive: true });
      await copyFile(join(this.paths.dataDir, asset.localPath), dest);
      localPath = relative(this.paths.dataDir, dest);
    }
    if (!localPath && !asset.url && !asset.hostedUrl) {
      throw new StudioError("invalid_input", `Asset "${asset.name}" has no file yet: wait for the generation to finish.`);
    }
    this.repo.addElementImage(element.id, { url: asset.url, localPath, hostedUrl: asset.hostedUrl, role, assetId: asset.id });
    return this.repo.getElementById(element.id)!;
  }

  /** Copies the project into a self-contained folder: scenes with the approved assets, storyboard.md and project.json. */
  exportProject(projectId: string, opts: ExportOptions = {}): Promise<ExportResult> {
    return exportProject(this, projectId, opts);
  }

  /** Absolute path and MIME type of an asset's file. */
  getAssetMedia(assetId: string): { asset: Asset; absPath: string | null; mimeType: string | null } {
    const asset = this.requireAsset(assetId);
    if (!asset.localPath) return { asset, absPath: null, mimeType: null };
    const absPath = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
    return { asset, absPath, mimeType: asset.mime ?? mimeFor(absPath) };
  }

  /** Absolute path and MIME type of the file of a completed generation. */
  getMedia(generationId: string): { generation: Generation; absPath: string | null; mimeType: string | null } {
    const generation = this.repo.getGeneration(generationId);
    if (!generation) throw new StudioError("not_found", `Generation not found: ${generationId}`);
    if (!generation.outputPath) return { generation, absPath: null, mimeType: null };
    const absPath = isAbsolute(generation.outputPath) ? generation.outputPath : join(this.paths.dataDir, generation.outputPath);
    return { generation, absPath, mimeType: mimeFor(absPath) };
  }


  // ───────────────────────── Project documents, config and prompt compiler ─────────────────────────

  private projectDir(project: Project): string {
    return join(this.paths.projectsDir, this.projectFolder(project));
  }

  private sharedRulesPath(): string {
    return join(this.paths.rootDir, "config", SHARED_RULES_FILE);
  }

  private loadProjectDocs(project: Project): ProjectDocs {
    return loadDocs(this.projectDir(project), this.sharedRulesPath());
  }

  private usesDocs(project: Project): boolean {
    return (project.config as ProjectConfigFull).docsVersion === 2;
  }

  /** The structured configuration of a project (stored settings plus what is derived from the scenes). */
  getConfig(projectId: string): ProjectConfigView {
    const project = this.requireProject(projectId);
    return configView(project, this.repo.listScenes(projectId));
  }

  /**
   * Imports project_config.json (project folder) into the database. Without `apply` it only reports. Raising a budget
   * or a cap goes through the usual user approval; the file is never read again afterwards.
   */
  importProjectConfig(projectId: string, opts: { apply?: boolean; userApproval?: string } = {}): ConfigImportPlan & { applied: boolean; file: string } {
    const project = this.requireProject(projectId);
    const file = join(this.projectDir(project), "project_config.json");
    if (!existsSync(file)) throw new StudioError("not_found", `No project_config.json in ${this.projectDir(project)}.`);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new StudioError("invalid_input", `project_config.json is not readable: ${(e as Error).message}`);
    }
    const scenes = this.repo.listScenes(projectId);
    const plan = planConfigImport(raw, project, scenes, this.models.list(), { image: this.models.config.defaults.keyframe, clip: this.models.config.defaults.clip });
    if (!opts.apply) return { ...plan, applied: false, file };
    this.updateProject(projectId, { ...plan.columns, config: plan.config as ProjectConfigInput }, { userApproval: opts.userApproval });
    return { ...plan, applied: true, file };
  }

  /** Reads one of the three documents. For a project that uses them, the text is returned exactly as written. */
  async getDoc(projectId: string, doc: DocKind): Promise<{ doc: DocKind; path: string | null; origin: string; sections: string[]; markdown: string }> {
    const project = this.requireProject(projectId);
    if (doc === "bible" && !this.usesDocs(project)) {
      const b = await this.getBible(projectId);
      return { doc, path: b.path, origin: "project", sections: b.sections, markdown: b.markdown };
    }
    const d = this.loadProjectDocs(project)[doc];
    return { doc, path: d.path, origin: d.origin, sections: d.sections.map((s) => s.title), markdown: d.markdown };
  }

  /** Writes a document (a section or the whole file). generation_rules written for a project becomes its own file. */
  async updateDoc(
    projectId: string,
    doc: DocKind,
    input: { section?: string; content: string; mode?: "replace" | "append" },
  ): Promise<{ doc: DocKind; path: string; sections: string[] }> {
    const project = this.requireProject(projectId);
    if (doc === "bible" && !this.usesDocs(project)) {
      const r = await this.updateBible(projectId, input);
      return { doc, path: r.path, sections: r.sections };
    }
    const current = this.loadProjectDocs(project)[doc];
    const path = join(this.projectDir(project), DOC_FILES[doc]);
    let md: string;
    if (input.section) md = writeSection(current.markdown, input.section, input.content, input.mode ?? "replace");
    else if (input.mode === "append") md = `${current.markdown.replace(/\s*$/, "")}\n\n${input.content.trim()}\n`;
    else md = input.content;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, md);
    return { doc, path, sections: parseSections(md).map((s) => s.title) };
  }

  /** Checks the documents against each other and against the database and the config. Reports, never rewrites. */
  lintDocs(projectId: string): { issues: DocIssue[]; counts: Record<DocIssue["severity"], number> } {
    const project = this.requireProject(projectId);
    const scenes = this.repo.listScenes(projectId);
    const elements = [...new Map(scenes.flatMap((s) => this.sceneElements(s)).map((e) => [e.handle, e])).values()];
    const clipLimit = (project.config as ProjectConfigFull).clipPromptMaxChars ?? CLIP_PROMPT_MAX;
    const issues = lintDocs({ project, scenes, elements, docs: this.loadProjectDocs(project), clipLimit });
    const counts = { error: 0, warning: 0, info: 0 };
    for (const i of issues) counts[i.severity]++;
    return { issues, counts };
  }

  /**
   * Compiles the prompt of a keyframe or a clip WITHOUT sending anything and without spending: the final text,
   * what went into it and why, what was left out, conflicts, warnings and the cost estimate.
   */
  async previewPrompt(sceneId: string, stage: Stage, opts: GenerateOptions = {}): Promise<PromptPreview> {
    const prepared = this.prepare(sceneId, stage, opts);
    if (!prepared.trace) throw new StudioError("invalid_input", "Prompt preview is available for keyframe and clip.");
    const { references, elements, sources, ...compile } = prepared.trace;
    const notSent = [
      "Costs, approvals, userApproval, pilot tests and quality-control procedures (operational rules of the system).",
      ...(stage === "clip" ? ["Project geography, fixed rules and element descriptions: already in the approved first frame."] : []),
      "Sections of the documents not listed in promptSources for this stage and scene.",
    ];
    return { estimate: this.toEstimate(prepared, Math.max(1, opts.count ?? 1)), prompt: prepared.prompt, length: prepared.prompt.length, compile, elements, references, sources, notSent };
  }

  private resolutionOf(project: Project, model: ModelConfig): { resolution?: string } {
    const r = (project.config as ProjectConfigFull).defaultResolution;
    return r && model.input.resolution ? { resolution: r } : {};
  }

  private compileFor(a: {
    project: Project;
    scene: Scene;
    stage: "keyframe" | "clip";
    modelId: string;
    elements: Element[];
    sections: ReturnType<typeof keyframeSections>;
    extra?: string;
    render: (text: string) => string;
    softLimit?: number;
    hardLimit?: number;
  }) {
    const cfg = a.project.config as ProjectConfigFull;
    let units: ReturnType<typeof selectUnits>["units"] = [];
    let report: SourceReport[] = [];
    let docWarnings: string[] = [];
    if (this.usesDocs(a.project) && cfg.promptSources?.length) {
      const sel = selectUnits(cfg.promptSources, this.loadProjectDocs(a.project), { stage: a.stage, scene: a.scene, elements: a.elements, modelId: a.modelId });
      ({ units, report } = sel);
      docWarnings = sel.warnings;
    }
    // Element descriptions and rules reach the keyframe through the element notes: do not repeat them.
    const alsoSent: TextRef[] =
      a.stage === "keyframe" ? a.elements.flatMap((e) => [{ id: `@${e.handle}`, text: e.description }, ...e.rules.map((r) => ({ id: `@${e.handle} rule`, text: r }))]) : [];
    const result = compilePrompt({
      sections: a.sections, docUnits: units, userInstructions: a.extra, alsoSent, render: a.render, softLimit: a.softLimit, hardLimit: a.hardLimit,
    });
    return { result, report, docWarnings };
  }

  private traceOf(compiled: ReturnType<Studio["compileFor"]>, elements: Element[], picks: { element: Element; image: ElementImage }[]): NonNullable<Prepared["trace"]> {
    const { prompt: _prompt, ...compile } = compiled.result;
    return {
      ...compile,
      sources: compiled.report,
      elements: elements.map((e) => ({ handle: e.handle, kind: e.kind, ruleCount: e.rules.length, imageCount: e.images.length })),
      references: picks.map((p) => ({ handle: p.element.handle, role: p.image.role, imageId: p.image.id })),
    };
  }

  // ───────────────────────── Interni ─────────────────────────

  private prepare(sceneId: string, stage: Stage, opts: GenerateOptions): Prepared {
    const scene = this.requireScene(sceneId);
    const project = this.requireProject(scene.projectId);
    const kind = STAGE_KIND[stage];
    const defaults = this.models.config.defaults;
    const cfg = project.config as ProjectConfigFull;
    // Precedence: model named in the call > routing by shot type > project default (config) > global default.
    const modelId =
      opts.model ??
      (stage === "keyframe"
        ? (this.models.config.routing.keyframe?.[scene.shotType] ?? cfg.defaultImageModel ?? defaults.keyframe)
        : stage === "clip"
          ? opts.quality || !cfg.defaultVideoModel
            ? this.clipModelId(scene, opts.quality ?? "draft")
            : (this.models.config.routing.clip?.[scene.shotType] ?? cfg.defaultVideoModel)
          : stage === "voiceover"
            ? defaults.voiceover
            : defaults.sfx);
    const model = this.models.get(modelId);
    if (model.kind !== kind) {
      throw new StudioError("model_error", `Model "${model.id}" produces ${model.kind}, but stage "${stage}" requires ${kind}.`);
    }
    const provider = this.providerFor(model);
    const warnings: string[] = [];

    if (stage === "keyframe") {
      const local = this.onLocation(project, scene);
      const sections = keyframeSections(scene, this.sceneState(scene), { ...local, invariants: promptRules(local, this.sceneElements(scene)) });
      const text = sections.map((x) => x.text).join("\n");
      const { elements, unknown } = resolveMentions([text], this.lookupIn(project.id));
      if (unknown.length) throw this.unknownElementError(unknown.map((u) => "@" + u));
      const max = model.maxReferenceImages ?? 4;
      const canRef = Boolean(model.input.referenceImages);
      const refAssets = (opts.referenceAssetIds ?? []).map((id) => this.requireAssetIn(project.id, id, "image"));
      if (refAssets.length && !canRef) warnings.push(`Model ${model.id} does not accept reference images: the given assets are ignored.`);
      const usedAssets = canRef ? refAssets.slice(0, max) : [];
      if (canRef && refAssets.length > usedAssets.length) {
        warnings.push(`Reference assets beyond the model limit (${max}): using ${usedAssets.length}.`);
      }
      const picks = canRef ? pickReferences(elements, max - usedAssets.length, referenceRolesForScene(scene)) : [];
      const total = elements.reduce((n, e) => n + e.images.length, 0);
      if (canRef && total > picks.length) {
        warnings.push(`Some reference images were not sent (model limit: ${max}).`);
      }
      const withoutImages = elements.filter((e) => e.images.length === 0).map((e) => e.name);
      if (withoutImages.length) warnings.push(`Elements without a reference image: ${withoutImages.join(", ")}.`);
      const compiled = this.compileFor({
        project, scene, stage, modelId: model.id, elements, sections, extra: opts.extraInstructions,
        render: (t) =>
          renderPrompt({
            text: t, elements, styleNote: project.styleNote, includeNotes: true, references: picks,
            extraReferences: usedAssets.map((a) => ({ name: a.name, description: a.description })),
          }),
        hardLimit: model.maxPromptChars,
      });
      const prompt = compiled.result.prompt;
      warnings.push(...compiled.result.warnings, ...compiled.docWarnings);
      const trace = this.traceOf(compiled, elements, picks);
      return {
        scene, project, model, stage, kind, prompt, warnings, errors: compiled.result.errors, trace,
        referenceCount: picks.length + usedAssets.length,
        parentAssetId: usedAssets[0]?.id ?? null,
        estimateRequest: { prompt, aspectRatio: project.aspectRatio, numImages: 1 },
        buildRequest: async () => ({
          prompt,
          aspectRatio: project.aspectRatio,
          numImages: 1,
          referenceImageUrls: [
            ...(await Promise.all(picks.map((p) => this.hostedElementImage(provider, p.image.id)))),
            ...(await Promise.all(usedAssets.map((a) => this.hostedAsset(provider, a)))),
          ],
        }),
      };
    }

    if (stage === "clip") {
      const chainPending = Boolean(opts.chainFromPrevious && !opts.startAssetId);
      let startAsset: Asset | null = null;
      let fromKeyframe = false;
      if (opts.startAssetId) {
        startAsset = this.requireAssetIn(project.id, opts.startAssetId, "image");
      } else if (chainPending) {
        // The last frame of the previous clip is extracted at submission time.
        const prev = this.previousScene(scene);
        warnings.push(`Starting from the last frame of the approved clip of scene ${prev.position}.`);
      } else if (scene.approvedKeyframeId) {
        startAsset = this.repo.getAsset(scene.approvedKeyframeId);
        fromKeyframe = true;
      } else {
        // Do not automatically pick the latest successful keyframe: it could be
        // an unchecked variant or belong to an earlier version of the shot.
        throw new StudioError(
          "invalid_input",
          `Scene "${scene.title}" has no approved keyframe: check and approve it before the clip, or give startAssetId explicitly.`,
        );
      }
      if (!startAsset && !chainPending) {
        throw new StudioError("invalid_input", `Scene "${scene.title}" has no keyframe: generate and approve it (or give startAssetId) before creating the clip.`);
      }
      if (startAsset && this.models.config.qa.keyframe.length) {
        // A clip costs far more than a check: do not start from an image that is
        // rejected, pending or never checked without an explicit opt-in.
        const qa = this.qaStatus(startAsset.id);
        if (qa.verdict === "fail") {
          throw new StudioError("qa_failed", `Keyframe "${startAsset.name}" was rejected by the quality check: regenerate it or approve it with a waiver before spending on the clip.`);
        }
        if ((qa.verdict === "none" || qa.verdict === "pending") && !opts.allowUncheckedStart) {
          throw new StudioError(
            "qa_required",
            `Keyframe "${startAsset.name}" has no passing QA check: run analyze and approve it, or use allowUncheckedStart only for an explicit test.`,
          );
        }
        if (opts.allowUncheckedStart && qa.verdict !== "pass" && qa.verdict !== "overridden") {
          warnings.push(`Starting from "${startAsset.name}" without a passing QA check, by explicit request (allowUncheckedStart).`);
        }
      }
      let endAsset: Asset | null = null;
      if (opts.endAssetId) {
        if (!model.input.endImage) throw new StudioError("model_error", `Model ${model.id} does not accept an end frame: pick one with endImage in config/models.json.`);
        endAsset = this.requireAssetIn(project.id, opts.endAssetId, "image");
      }
      const start = startAsset;
      // The elements of the clip are those mentioned in the scene texts; their rules were already
      // checked on the keyframe and do not go into the video prompt (see clipSections).
      const elements = this.sceneElements(scene);
      const referenceMode = Boolean(model.input.referenceImages && !model.input.startImage);
      const extraReferenceAssets = referenceMode
        ? (opts.referenceAssetIds ?? []).map((id) => this.requireProjectAsset(project.id, id))
        : [];
      const extraImageAssets = extraReferenceAssets.filter((asset) => asset.kind === "image");
      const extraVideoAssets = extraReferenceAssets.filter((asset) => asset.kind === "video");
      const extraAudioAssets = extraReferenceAssets.filter((asset) => asset.kind === "audio");
      const label = (n: number) => model.referenceLabel.replace("{n}", String(n));
      // At most two views per element: too many images (e.g. three photos of the bag, one hanging by a
      // single handle) confuse the model more than they help.
      const maxPicks = Math.max(0, Math.min((model.maxReferenceImages ?? 30) - 1 - extraImageAssets.length, elements.length * 2));
      const referencePicks = referenceMode ? pickReferences(elements, maxPicks, referenceRolesForScene(scene)) : [];
      const labelsByElement = new Map<string, string[]>();
      referencePicks.forEach((pick, index) => {
        labelsByElement.set(pick.element.id, [...(labelsByElement.get(pick.element.id) ?? []), label(index + 2)]);
      });
      // Models with their own subjects (e.g. Kling): the mentioned elements with images become @Element1, @Element2...
      const spec = model.input.elements;
      const subjects = spec ? elements.filter((e) => e.images.length).slice(0, spec.maxElements) : [];
      const mentionLabel = referenceMode && referencePicks.length
        ? (el: Element) => (labelsByElement.has(el.id) ? `${el.name} (${labelsByElement.get(el.id)![0]})` : el.name)
        : spec && subjects.length
        ? (el: Element) => {
            const n = subjects.indexOf(el);
            return n >= 0 ? `${el.name} (${spec.mention.replace("{n}", String(n + 1))})` : el.name;
          }
        : undefined;
      // A product that is taken, moved or revealed in the scene must reach the model as a
      // reference (or as the last frame): otherwise the model only sees it in the first frame,
      // often partially, and invents the rest (S7: a different bag just lifted from the seat).
      // Only real changes count (from one state to another), not the state declared for the first time.
      const props = elements.filter((e) => e.kind === "prop" && e.images.length);
      const propSeen = (e: Element) =>
        (referenceMode && referencePicks.some((p) => p.element.id === e.id)) || subjects.some((s) => s.id === e.id);
      const blind = props.filter((e) => !propSeen(e));
      const realChanges = this.sceneState(scene).changes.filter((c) => c.from !== null);
      // A product changes state if the scene mentions it (@handle) in the action or the end, or if
      // a continuity change names it. The other products in frame stay as in the first frame.
      const handled = (e: Element) => extractMentions([scene.motionPrompt, scene.actionEnd].join("\n")).includes(e.handle);
      const named = (e: Element) =>
        realChanges.some((c) => [c.key, c.from ?? "", c.to].some((t) => t.toLowerCase().includes(e.handle)));
      const changing = blind.filter((e) => handled(e) || named(e));
      if (changing.length && !endAsset && !opts.allowNoProductReference) {
        throw new StudioError(
          "reference_required",
          `In "${scene.title}" ${changing.map((e) => "@" + e.handle).join(", ")} changes state, but ${model.id} only sees it in the first frame and will invent the rest. ` +
            `Pass endAssetId with a last frame in which the product is correct, or split the action into shorter shots. ` +
            `A reference model (reference-to-video) does not lock the first frame: use it only if the user explicitly chooses it.`,
        );
      }
      const anchor = referenceMode
        ? `${label(1)} is the first frame of this shot: start exactly from it, with the same framing, camera position, background, and every person and object in the same place.`
        : "Start exactly from the given first frame: same framing, background, and every person and object in the same place.";
      const identity = referenceMode
        ? [
            ...elements
              .filter((el) => labelsByElement.has(el.id))
              .map((el) => `Keep ${el.name} exactly as in ${labelsByElement.get(el.id)!.join(" and ")}.`),
            ...extraImageAssets.map((asset, i) => `${label(referencePicks.length + i + 2)} is ${asset.name}: use it only as described above.`),
            ...extraVideoAssets.map((asset, i) => `Video ${i + 1} (${asset.name}) is only for camera movement and timing.`),
            ...extraAudioAssets.map((asset, i) => `Audio ${i + 1} (${asset.name}) is only for rhythm and sound.`),
          ]
        : [];
      const sections = clipSections(scene, { anchor, identity, nativeAudio: Boolean(model.input.generateAudio) });
      // No style note in the clip: the style is already in the first frame, and those characters are needed for the action.
      const compiled = this.compileFor({
        project, scene, stage, modelId: model.id, elements, sections, extra: opts.extraInstructions,
        render: (t) => renderPrompt({ text: t, elements, includeNotes: false, mentionLabel }),
        softLimit: (project.config as ProjectConfigFull).clipPromptMaxChars ?? CLIP_PROMPT_MAX,
        hardLimit: model.maxPromptChars,
      });
      const prompt = compiled.result.prompt;
      warnings.push(...compiled.result.warnings, ...compiled.docWarnings);
      const trace = this.traceOf(compiled, elements, referencePicks);
      const effective = resolveDuration(model, scene.durationS);
      if (effective !== undefined && Math.abs(effective - scene.durationS) > 0.01) {
        warnings.push(`Scene duration ${scene.durationS}s, the model will produce ${effective}s.`);
      }
      return {
        scene, project, model, stage, kind, prompt, warnings, errors: compiled.result.errors, trace,
        overLimit: compiled.result.overLimit ? { length: prompt.length, limit: compiled.result.softLimit! } : undefined,
        referenceCount: referenceMode ? referencePicks.length + extraImageAssets.length + extraVideoAssets.length + extraAudioAssets.length + 1 : subjects.length,
        parentAssetId: start?.id ?? null,
        estimateRequest: { prompt, durationS: scene.durationS },
        buildRequest: async () => {
          if (!start) throw new StudioError("invalid_input", "The starting image of the clip is missing.");
          const maxRefs = spec?.maxReferences ?? 3;
          if (referenceMode) {
            const referenceImageUrls = [
              await this.hostedAsset(provider, start),
              ...(await Promise.all(referencePicks.map((pick) => this.hostedElementImage(provider, pick.image.id)))),
              ...(await Promise.all(extraImageAssets.map((asset) => this.hostedAsset(provider, asset)))),
            ];
            return {
              prompt,
              durationS: scene.durationS,
              aspectRatio: project.aspectRatio,
              ...this.resolutionOf(project, model),
              referenceImageUrls,
              ...(extraVideoAssets.length
                ? { referenceVideoUrls: await Promise.all(extraVideoAssets.map((asset) => this.hostedAsset(provider, asset))) }
                : {}),
              ...(extraAudioAssets.length
                ? { referenceAudioUrls: await Promise.all(extraAudioAssets.map((asset) => this.hostedAsset(provider, asset))) }
                : {}),
            };
          }
          return {
            prompt,
            durationS: scene.durationS,
            startImageUrl: await this.hostedAsset(provider, start),
            ...this.resolutionOf(project, model),
            ...(endAsset ? { endImageUrl: await this.hostedAsset(provider, endAsset) } : {}),
            ...(subjects.length
              ? {
                  elements: await Promise.all(
                    subjects.map(async (el) => {
                      const picks = pickReferences([el], 1 + maxRefs, referenceRolesForScene(scene));
                      const urls = await Promise.all(picks.map((p) => this.hostedElementImage(provider, p.image.id)));
                      return { frontalImageUrl: urls[0]!, referenceImageUrls: urls.slice(1) };
                    }),
                  ),
                }
              : {}),
          };
        },
      };
    }

    if (stage === "voiceover") {
      if (!scene.voiceover.trim()) throw new StudioError("invalid_input", `Scene "${scene.title}" has no voiceover text.`);
      const { elements } = resolveMentions([scene.visualPrompt], this.lookupIn(project.id));
      const voice = opts.voice ?? elements.find((e) => e.voiceId)?.voiceId ?? defaults.voice;
      const req: GenerationRequest = { text: scene.voiceover, voice };
      return { scene, project, model, stage, kind, prompt: scene.voiceover, warnings, referenceCount: 0, errors: [], parentAssetId: null, estimateRequest: req, buildRequest: async () => req };
    }

    if (!scene.sfx.trim()) throw new StudioError("invalid_input", `Scene "${scene.title}" has no sound effects description.`);
    const req: GenerationRequest = { text: scene.sfx, durationS: scene.durationS };
    return { scene, project, model, stage, kind, prompt: scene.sfx, warnings, referenceCount: 0, errors: [], parentAssetId: null, estimateRequest: req, buildRequest: async () => req };
  }

  /** Clip model: given by hand > routing by shot type > default. */
  private clipModelId(scene: Scene, quality: "draft" | "final"): string {
    const r = this.models.config.routing;
    const d = this.models.config.defaults;
    return quality === "final" ? (r.clipFinal?.[scene.shotType] ?? d.clipFinal) : (r.clip?.[scene.shotType] ?? d.clip);
  }

  private previousScene(scene: Scene): Scene {
    const scenes = this.repo.listScenes(scene.projectId);
    const prev = scenes.find((s) => s.position === scene.position - 1);
    if (!prev) throw new StudioError("invalid_input", `Scene "${scene.title}" is the first: there is no previous scene.`);
    if (!prev.approvedClipId) throw new StudioError("invalid_input", `The previous scene ("${prev.title}") has no approved clip.`);
    return prev;
  }

  /** Initial and final continuity state of a scene (inherits from the previous ones). */
  private sceneState(scene: Scene): ShotState {
    const scenes = this.repo.listScenes(scene.projectId);
    const states = shotStates(scenes);
    return states[scenes.findIndex((s) => s.id === scene.id)] ?? { start: {}, end: { ...scene.continuity }, changes: [] };
  }

  /** Sends a variant; if it fails after others were sent, it says so and lists the ones in progress. */
  private async submitOrPartial(submit: () => Promise<{ requestId: string }>, sent: Generation[], count: number): Promise<string> {
    try {
      return (await submit()).requestId;
    } catch (e) {
      if (!sent.length) throw e;
      throw new StudioError(
        "partial_submit",
        `Sent ${sent.length} of ${count} variants, then the provider rejected the next one: ${(e as Error).message}\nGenerations already in progress (and billed), to check with check_generations: ${sent.map((g) => g.id).join(", ")}.`,
      );
    }
  }

  /** Asset da id di asset o di generazione riuscita. */
  private resolveAsset(id: string): Asset {
    const asset = this.repo.getAsset(id);
    if (asset) return asset;
    const gen = this.repo.getGeneration(id);
    const fromGen = gen ? this.repo.getAssetByGeneration(gen.id) : null;
    if (fromGen) return fromGen;
    throw new StudioError("not_found", gen ? `Generation ${id} has no asset yet (status: ${gen.status}).` : `Asset or generation not found: ${id}`);
  }

  /** Scene an asset belongs to: given, from the generation, from the approvals or from the source asset. */
  private sceneForAsset(asset: Asset, sceneId?: string): Scene {
    if (sceneId) {
      const s = this.requireScene(sceneId);
      if (s.projectId !== asset.projectId) throw new StudioError("invalid_input", `Scene ${sceneId} belongs to another project.`);
      return s;
    }
    const fromGen = asset.generationId ? this.repo.getGeneration(asset.generationId)?.sceneId : null;
    if (fromGen) return this.requireScene(fromGen);
    const scenes = this.repo.listScenes(asset.projectId);
    const approved = scenes.find((s) => s.approvedKeyframeId === asset.id || s.approvedClipId === asset.id);
    if (approved) return approved;
    if (asset.parentAssetId) {
      const parent = this.repo.getAsset(asset.parentAssetId);
      if (parent) return this.sceneForAsset(parent);
    }
    throw new StudioError("invalid_input", `Cannot tell which scene "${asset.name}" belongs to: give sceneId.`);
  }

  private judgesFor(target: ReviewTarget, ids?: string[]): JudgeConfig[] {
    const list = ids?.length ? ids : this.models.config.qa[target];
    if (!list.length) throw new StudioError("model_error", `No judge configured for "${target}": add them in config/models.json (judges and qa).`);
    return list.map((id) => this.models.judge(id));
  }

  private providerForJudge(judge: JudgeConfig): MediaProvider {
    const p = this.providers[judge.provider];
    if (!p) throw new StudioError("model_error", `No provider "${judge.provider}" configured for judge ${judge.id}.`);
    return p;
  }

  private judgeCost(judge: JudgeConfig, asset: Asset, scene: Scene): number {
    if (judge.pricing.unit === "call") return judge.pricing.usd;
    const gen = asset.generationId ? this.repo.getGeneration(asset.generationId) : null;
    const req = gen?.params.request as { durationS?: number } | undefined;
    const model = gen ? this.models.list().find((m) => m.id === gen.modelId) : undefined;
    const seconds = (model ? resolveDuration(model, req?.durationS) : undefined) ?? scene.durationS;
    return Math.round(judge.pricing.usd * seconds * 10000) / 10000;
  }

  /**
   * What the judges read from the project's documents: the sections listed in `checkSources` of the config,
   * selected by the same rules as the prompts (scope, elements, stage). A cut is judged as a clip. Items that repeat
   * a rule the judge already gets from the database are left out.
   */
  private documentRulesForJudges(project: Project, scene: Scene, target: ReviewTarget): string {
    const cfg = project.config as ProjectConfigFull;
    if (!this.usesDocs(project) || !cfg.checkSources?.length) return "";
    const sel = selectUnits(cfg.checkSources, this.loadProjectDocs(project), {
      stage: target === "keyframe" ? "keyframe" : "clip",
      scene,
      elements: this.sceneElements(scene),
      modelId: "",
    });
    const known = [...this.onLocation(project, scene).invariants, ...this.sceneElements(scene).flatMap((e) => e.rules)];
    const bySource = new Map<string, string[]>();
    for (const u of sel.units) {
      if (known.some((k) => isDuplicate(u.text, k))) continue;
      bySource.set(`${u.doc}: ${u.heading}`, [...(bySource.get(`${u.doc}: ${u.heading}`) ?? []), u.text]);
    }
    return [...bySource].map(([title, items]) => `${title}\n${items.map((t) => `- ${t}`).join("\n")}`).join("\n");
  }

  private async judgeContext(project: Project, scene: Scene, target: ReviewTarget): Promise<JudgeContext> {
    const path = this.biblePath(project);
    const md = existsSync(path) ? await readFile(path, "utf8") : "";
    const scenes = this.repo.listScenes(project.id);
    const idx = scenes.findIndex((s) => s.id === scene.id);
    const state = shotStates(scenes)[idx] ?? { start: {}, end: {}, changes: [] };
    const products = this.sceneElements(scene)
      .filter((e) => e.kind === "prop")
      .map((e) => ({ name: e.name, description: e.description.slice(0, 400) }));
    const docRules = this.documentRulesForJudges(project, scene, target);
    return {
      target,
      brief: project.brief,
      geography: this.onLocation(project, scene).geography,
      invariants: checkRules(this.houseRules(), this.onLocation(project, scene), scene, this.sceneElements(scene), target),
      rules: [(md && !this.usesDocs(project) && (getSection(md, "Rules and prohibitions") ?? getSection(md, "Regole e divieti"))) || "", docRules].filter(Boolean).join("\n\n"),
      scene,
      state,
      previous: idx > 0 ? scenes[idx - 1]! : null,
      products,
    };
  }

  private qaDir(project: Project): string {
    return join(this.paths.projectsDir, this.projectFolder(project), "qa");
  }

  private absPath(asset: Asset): string {
    if (!asset.localPath) throw new StudioError("invalid_input", `Asset "${asset.name}" has no local file (wait for the download to finish).`);
    const abs = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
    if (!existsSync(abs)) throw new StudioError("not_found", `File missing for "${asset.name}": ${abs}`);
    return abs;
  }

  private async contactSheetFor(project: Project, scene: Scene, asset: Asset): Promise<string | null> {
    if (!asset.localPath) return null;
    const ffmpeg = await requireFfmpeg();
    const out = join(this.qaDir(project), `s${scene.position}-${slugify(asset.name) || asset.id}-contact-sheet.jpg`);
    return (await contactSheet(ffmpeg, this.absPath(asset), out)).path;
  }

  /** Polls the running judges and saves the outcomes. */
  private async refreshReviews(batchId: string): Promise<Review[]> {
    const reviews = this.repo.listReviews({ batchId });
    for (const r of reviews) {
      if (r.status !== "running" || !r.requestId || !r.endpoint) continue;
      const judge = this.models.listJudges().find((j) => j.id === r.judgeId);
      const provider = judge ? this.providers[judge.provider] : undefined;
      if (!judge || !provider) {
        this.repo.updateReview(r.id, { status: "failed", error: `Judge ${r.judgeId} is no longer configured.`, costUsd: 0 });
        continue;
      }
      const poll = await provider.pollRaw(r.endpoint, r.requestId);
      if (poll.state === "running") continue;
      if (poll.state === "failed") {
        this.repo.updateReview(r.id, { status: "failed", error: poll.error, costUsd: 0 });
        continue;
      }
      const out = getPath(poll.data, judge.output.textPath);
      const text = typeof out === "string" ? out : JSON.stringify(out ?? poll.data);
      const parsed = parseJudgeOutput(text);
      const rawCost = judge.output.costPath ? getPath(poll.data, judge.output.costPath) : undefined;
      const realCost = typeof rawCost === "string" && rawCost.trim() !== "" ? Number(rawCost) : rawCost;
      this.repo.updateReview(r.id, {
        status: "done",
        verdict: parsed.verdict,
        issues: parsed.issues,
        raw: text,
        ...(typeof realCost === "number" && Number.isFinite(realCost) ? { costUsd: Math.round(realCost * 10000) / 10000 } : {}),
      });
    }
    return this.repo.listReviews({ batchId });
  }

  private async waitReviews(batchId: string, timeoutS: number, intervalMs = 2000): Promise<Review[]> {
    const deadline = Date.now() + Math.max(0, timeoutS) * 1000;
    let reviews = await this.refreshReviews(batchId);
    while (reviews.some((r) => r.status === "running") && Date.now() < deadline) {
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
      reviews = await this.refreshReviews(batchId);
    }
    return reviews;
  }

  private qaReport(batchId: string, imagePath: string | null, notes: string[]): QaReport {
    const reviews = this.repo.listReviews({ batchId }).reverse();
    const first = reviews[0];
    if (!first) throw new StudioError("not_found", `Check not found: ${batchId}`);
    const verdict = combineVerdicts(reviews);
    if (verdict === "pending") notes.push("Some judges have not answered yet: read the outcome again with check_qa.");
    return {
      batchId,
      target: first.target,
      assetId: first.assetId,
      sceneId: first.sceneId,
      verdict,
      costUsd: Math.round(reviews.reduce((n, r) => n + (r.status === "failed" ? 0 : r.costUsd), 0) * 10000) / 10000,
      reviews: reviews.map((r) => ({ id: r.id, judge: r.judgeId, status: r.status, verdict: r.verdict, issues: r.issues, error: r.error })),
      imagePath,
      notes,
    };
  }

  private toEstimate(p: Prepared, count: number): Estimate {
    const unit = estimateCost(p.model, p.estimateRequest);
    return {
      stage: p.stage,
      modelId: p.model.id,
      count,
      unitCostUsd: unit,
      totalUsd: Math.round(unit * count * 10000) / 10000,
      pricingVerified: p.model.pricing.verified,
      pricingNote: p.model.pricing.note,
      referenceCount: p.referenceCount,
      budgetUsd: p.project.budgetUsd,
      spentUsd: this.repo.spentUsd(p.project.id),
      warnings: [...p.warnings, ...p.errors.map((e) => `BLOCKING: ${e}`)],
    };
  }

  private async refreshOne(gen: Generation): Promise<Generation> {
    const model = this.models.get(gen.modelId);
    const provider = this.providerFor(model);
    if (!gen.requestId) return this.fail(gen, "Generation without a request identifier.");
    const poll = await provider.poll(model, gen.requestId);
    if (poll.state === "running") return gen;
    if (poll.state === "failed") return this.fail(gen, poll.error);
    const updated = this.repo.updateGeneration(gen.id, { status: "succeeded", outputUrl: poll.outputUrl, finished: true });
    this.emit("generation", updated);
    return this.retryDownload(updated);
  }

  private async retryDownload(gen: Generation): Promise<Generation> {
    if (!gen.outputUrl) return gen;
    const asset = this.ensureAsset(gen);
    try {
      const dir = this.assetDir(this.requireProject(gen.projectId), asset.kind);
      const dest = await downloadTo(this.fetchFile, gen.outputUrl, join(dir, uniqueBase(dir, slugify(asset.name) || gen.id)));
      const updated = this.repo.updateGeneration(gen.id, { outputPath: relative(this.paths.dataDir, dest), error: null });
      this.repo.updateAsset(asset.id, { localPath: updated.outputPath, mime: mimeFor(dest) });
      this.emit("generation", updated);
      return updated;
    } catch (e) {
      // The generation succeeded (and is billed): keep the URL and retry at the next refresh.
      return this.repo.updateGeneration(gen.id, { error: `Local download failed: ${(e as Error).message}` });
    }
  }

  private fail(gen: Generation, error: string): Generation {
    const updated = this.repo.updateGeneration(gen.id, { status: "failed", error, costUsd: 0, finished: true });
    this.emit("generation", updated);
    return updated;
  }

  /** URL usable by the provider for an element image (uploads the local file if needed). */
  private async hostedElementImage(provider: MediaProvider, imageId: string): Promise<string> {
    const owner = this.repo.getElementByImage(imageId);
    for (const el of owner ? [owner] : []) {
      const img = el.images.find((i) => i.id === imageId);
      if (!img) continue;
      if (img.hostedUrl && !provider.inlineUploads) return img.hostedUrl;
      if (img.localPath) {
        const abs = join(this.paths.dataDir, img.localPath);
        if (existsSync(abs)) {
          const url = await provider.upload(abs);
          if (!provider.inlineUploads) this.repo.setElementImageHosted(img.id, url);
          return url;
        }
      }
      if (img.url) return img.url;
      throw new StudioError("not_found", `Image ${imageId} of @${el.handle} has neither a URL nor a local file.`);
    }
    throw new StudioError("not_found", `Element image not found: ${imageId}`);
  }

  /** URL usable by the provider for an asset (uploads the local file if needed and remembers the URL). */
  private async hostedAsset(provider: MediaProvider, asset: Asset): Promise<string> {
    if (asset.hostedUrl && !provider.inlineUploads) return asset.hostedUrl;
    if (asset.localPath) {
      const abs = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
      if (existsSync(abs)) {
        const url = await provider.upload(abs);
        if (!provider.inlineUploads) this.repo.updateAsset(asset.id, { hostedUrl: url });
        return url;
      }
    }
    if (asset.url) return asset.url;
    throw new StudioError("invalid_input", `Asset "${asset.name}" has no usable file yet.`);
  }

  /** Creates (only once) the asset of a successful generation. */
  private ensureAsset(gen: Generation): Asset {
    const existing = this.repo.getAssetByGeneration(gen.id);
    if (existing) return existing;
    const scene = gen.sceneId ? this.repo.getScene(gen.sceneId) : null;
    const n = this.repo.listGenerations({ projectId: gen.projectId, ...(gen.sceneId ? { sceneId: gen.sceneId } : {}), stage: gen.stage, status: "succeeded" }).length;
    const parentId = typeof gen.params.parentAssetId === "string" ? gen.params.parentAssetId : null;
    const asset = this.repo.insertAsset({
      projectId: gen.projectId,
      kind: ASSET_KIND_FOR_KIND[gen.kind],
      name:
        typeof gen.params.assetName === "string" && gen.params.assetName
          ? gen.params.assetName
          : `${scene ? `S${scene.position} ` : ""}${gen.params.freeform ? "image" : gen.stage} ${n}`,
      description: "",
      tags: [gen.stage],
      source: "generated",
      generationId: gen.id,
      parentAssetId: parentId && this.repo.getAsset(parentId) ? parentId : null,
      url: gen.outputUrl,
      hostedUrl: gen.hostedUrl,
    });
    this.emit("asset", asset);
    return asset;
  }

  /** Folder of an element's images: <project>/elements/<handle>, or library/elements/<handle> for library elements. */
  private elementImageDir(el: Element): string {
    const project = el.projectId ? this.repo.getProject(el.projectId) : null;
    return project ? join(this.paths.projectsDir, this.projectFolder(project), "elements", el.handle) : join(this.paths.elementsDir, el.handle);
  }

  /** Name of the project folder in data/projects/: readable name, assigned only once. */
  private projectFolder(project: Project): string {
    if (project.folder) return project.folder;
    const taken = new Set(this.repo.listProjects().map((p) => p.folder).filter((f): f is string => Boolean(f)));
    const base = slugify(project.name) || "project";
    let folder = base;
    for (let i = 2; taken.has(folder); i++) folder = `${base}-${i}`;
    this.repo.setProjectFolder(project.id, folder);
    project.folder = folder;
    return folder;
  }

  private biblePath(project: Project): string {
    return join(this.paths.projectsDir, this.projectFolder(project), BIBLE_FILE);
  }

  private bibleAutoData(projectId: string): BibleAutoData {
    const summary = this.getProjectSummary(projectId);
    const texts = summary.scenes.flatMap((s) => sceneTexts(s));
    const { elements } = resolveMentions(texts, this.lookupIn(projectId));
    const referenceAssets = this.repo
      .listAssets({ projectId })
      .filter((a) => a.source === "upload")
      .map((a) => ({ id: a.id, name: a.name, kind: a.kind, description: a.description, tags: a.tags }));
    return {
      project: summary.project,
      totalDurationS: summary.totalDurationS,
      sceneCount: summary.scenes.length,
      spentUsd: summary.spentUsd,
      elements,
      referenceAssets,
    };
  }

  private assetDir(project: Project, kind: AssetKind): string {
    return join(this.paths.projectsDir, this.projectFolder(project), ASSET_DIR[kind]);
  }

  private requireAsset(id: string): Asset {
    const a = this.repo.getAsset(id);
    if (!a) throw new StudioError("not_found", `Asset not found: ${id}`);
    return a;
  }

  private requireAssetIn(projectId: string, id: string, kind: AssetKind): Asset {
    const a = this.requireAsset(id);
    if (a.projectId !== projectId) throw new StudioError("invalid_input", `Asset "${a.name}" belongs to another project.`);
    if (a.kind !== kind) throw new StudioError("invalid_input", `Asset "${a.name}" is of type ${a.kind}, ${kind} is required.`);
    return a;
  }

  private requireProjectAsset(projectId: string, id: string): Asset {
    const a = this.requireAsset(id);
    if (a.projectId !== projectId) throw new StudioError("invalid_input", `Asset "${a.name}" belongs to another project.`);
    return a;
  }

  private providerFor(model: ModelConfig): MediaProvider {
    const p = this.providers[model.provider];
    if (!p) throw new StudioError("model_error", `No provider "${model.provider}" configured for model ${model.id}.`);
    return p;
  }

  private requireProject(id: string): Project {
    const p = this.repo.getProject(id);
    if (!p) throw new StudioError("not_found", `Project not found: ${id}`);
    return p;
  }

  private requireScene(id: string): Scene {
    const s = this.repo.getScene(id);
    if (!s) throw new StudioError("not_found", `Scene not found: ${id}`);
    return s;
  }

  private unknownElementError(items: string[], perScene = false, projectId?: string): StudioError {
    const own = projectId ? this.repo.listElements({ projectId }).map((e) => "@" + e.handle) : [];
    const library = this.repo.listElements({ projectId: null }).map((e) => "@" + e.handle);
    const what = perScene ? `Elements that do not exist in the shot list:\n- ${items.join("\n- ")}` : `Elements that do not exist: ${items.join(", ")}`;
    const lines = [what];
    if (projectId) lines.push(`Project elements: ${own.join(", ") || "(none)"}`);
    lines.push(`In the library (copied into the project on first use, or with copy_element): ${library.join(", ") || "(none)"}`);
    lines.push("Create the element in the project with upsert_element (projectId) or copy it from another project with copy_element.");
    return new StudioError("unknown_element", lines.join("\n"));
  }
}

/** Texts of a scene where @handle mentions can appear. */
function sceneTexts(s: Partial<SceneInput>): string[] {
  return [s.visualPrompt, s.motionPrompt, s.camera, s.actionStart, s.actionEnd, ...Object.values(s.continuity ?? {}), ...(s.mustNot ?? [])].filter(
    (t): t is string => typeof t === "string",
  );
}

/** Request body for a judge, according to the registry mapping. */
function judgeInput(judge: JudgeConfig, system: string, prompt: string, mediaUrls: string[]): Record<string, unknown> {
  const input: Record<string, unknown> = { ...judge.input.fixed, [judge.input.prompt]: prompt };
  if (judge.input.system) input[judge.input.system] = system;
  input[judge.input.media] = judge.input.mediaMode === "array" ? mediaUrls : mediaUrls[0];
  return input;
}

export function normalizeHandle(h: string): string {
  return h.trim().replace(/^@/, "").toLowerCase();
}

const fmt = (usd: number) => `$${usd.toFixed(2)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
