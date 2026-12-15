import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
import { blockingLine, CLIP_PROMPT_MAX, clipSections, fitSections, keyframeSections, reviewStoryboard, shotStates, type DirectionIssue, type ShotState } from "./direction.js";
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

export interface StudioDeps {
  repo: Repository;
  models: ModelRegistry;
  /** Provider per nome (chiave = campo `provider` dei modelli). */
  providers: Record<string, MediaProvider>;
  paths: StudioPaths;
  fetchFile?: FileFetcher;
}

export interface GenerateOptions {
  /** Alias del modello (vedi config/models.json). */
  model?: string;
  /** Solo per i clip: bozza economica o versione finale. Ignorato se `model` è indicato. */
  quality?: "draft" | "final";
  /** Numero di varianti (keyframe). */
  count?: number;
  /** Voce (voiceover). */
  voice?: string;
  /** Keyframe: altri asset di riferimento; con Seedance 2.5 R2V accetta immagini, video e audio. */
  referenceAssetIds?: string[];
  /** Clip: asset immagine di partenza, al posto del keyframe approvato. */
  startAssetId?: string;
  /** Clip: asset immagine dell'ultimo frame (solo modelli che lo accettano). */
  endAssetId?: string;
  /** Clip: parte dall'ultimo frame della clip approvata della scena precedente (inquadratura continua). */
  chainFromPrevious?: boolean;
  /**
   * Permette esplicitamente di usare un'immagine di partenza senza QA passato.
   * Da usare solo per prove o reference già verificate fuori dal sistema.
   */
  allowUncheckedStart?: boolean;
  /**
   * Clip: consente un modello che vede il prodotto solo nel primo frame anche se nella scena
   * il prodotto cambia stato (preso, spostato, rivelato). Solo per prove esplicite.
   */
  allowNoProductReference?: boolean;
  /** Tetto di spesa per questa chiamata. */
  maxCostUsd?: number;
  /** Consente di superare il budget del progetto o il tetto della scena. Richiede userApproval. */
  allowOverBudget?: boolean;
  /**
   * Parole testuali dell'utente che autorizzano una deroga (superare il budget). Non si inventa:
   * senza una frase dell'utente che lo chiede, l'operazione non si fa.
   */
  userApproval?: string;
}

/** Esito di un controllo di qualità (keyframe, clip o taglio). */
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
  /** Foglio provini (clip) o fotogrammi affiancati (taglio), per il controllo a vista. */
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
  /** Asset da cui deriva il risultato (riferimento principale o immagine di partenza). */
  parentAssetId: string | null;
  /** Costruisce la richiesta definitiva (può caricare file: è asincrona). */
  buildRequest: () => Promise<GenerationRequest>;
  estimateRequest: GenerationRequest;
  referenceCount: number;
  warnings: string[];
}

const ASSET_DIR: Record<AssetKind, string> = { image: "immagini", audio: "audio", video: "video" };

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
 * Livello applicativo: l'unico punto di ingresso alla logica del progetto.
 * Il server MCP e una futura interfaccia web sono solo adattatori sottili sopra questa classe.
 * Emette l'evento "generation" a ogni cambio di stato di una generazione.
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

  /** Crea uno Studio con database su disco. Il chiamante fornisce i provider. */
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
   * Element di un progetto (projectId) o, senza projectId, della libreria: i modelli da copiare
   * nei progetti. Ogni progetto ha le sue copie: modificarle non tocca gli altri progetti.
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
      throw new StudioError("invalid_input", `Handle non valido: "${input.handle}". Usa minuscole, numeri e trattini (es. nuvi-grande).`);
    }
    if (input.projectId) this.requireProject(input.projectId);
    return this.repo.upsertElement({ ...input, handle, projectId: input.projectId ?? null });
  }

  /** Copia un element della libreria (o di un altro progetto) nel progetto indicato. */
  copyElement(handle: string, toProjectId: string, fromProjectId?: string): Element {
    const h = normalizeHandle(handle);
    this.requireProject(toProjectId);
    if (this.repo.getElementByHandle(h, toProjectId)) {
      throw new StudioError("invalid_input", `@${h} esiste già nel progetto: modificalo con upsert_element.`);
    }
    const src = this.repo.getElementByHandle(h, fromProjectId ?? null);
    if (!src) throw this.unknownElementError(["@" + h], false, fromProjectId);
    return this.repo.copyElement(src.id, toProjectId);
  }

  /**
   * Risolve una menzione nel progetto. Se il progetto non ha l'element ma la libreria sì, ne crea
   * una copia nel progetto (da quel momento è del progetto).
   */
  private lookupIn(projectId: string): (handle: string) => Element | null {
    return (handle: string) => {
      const own = this.repo.getElementByHandle(handle, projectId);
      if (own) return own;
      const lib = this.repo.getElementByHandle(handle, null);
      return lib ? this.repo.copyElement(lib.id, projectId) : null;
    };
  }

  /** Importa gli elements da un file JSON (idempotente: aggiorna quelli già presenti). */
  async importElements(path = this.paths.seedElementsPath, projectId?: string): Promise<{ imported: number }> {
    if (projectId) this.requireProject(projectId);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      throw new StudioError("invalid_input", `Impossibile leggere ${path}: ${(e as Error).message}`);
    }
    if (!Array.isArray(raw)) throw new StudioError("invalid_input", `${path} deve contenere un array di elements.`);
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

  /** Scarica in locale le immagini di riferimento, così non dipendono da servizi esterni. */
  async cacheElementImages(): Promise<{ downloaded: number; skipped: number; failed: { handle: string; error: string }[] }> {
    let downloaded = 0;
    let skipped = 0;
    const failed: { handle: string; error: string }[] = [];
    // Le copie di un element nei progetti condividono gli URL: ogni file si scarica una volta sola.
    const byUrl = new Map<string, string>();
    for (const el of this.repo.listElements({})) {
      for (const img of el.images) {
        if (img.localPath && existsSync(join(this.paths.dataDir, img.localPath))) {
          if (img.url) byUrl.set(img.url, img.localPath);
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
        const known = byUrl.get(img.url);
        if (known) {
          this.repo.setElementImageLocal(img.id, known);
          skipped++;
          continue;
        }
        try {
          const dest = await downloadTo(this.fetchFile, img.url, join(this.paths.elementsDir, el.handle, `${img.position}-${img.role}`));
          this.repo.setElementImageLocal(img.id, relative(this.paths.dataDir, dest));
          byUrl.set(img.url, relative(this.paths.dataDir, dest));
          downloaded++;
        } catch (e) {
          failed.push({ handle: el.handle, error: (e as Error).message });
        }
      }
    }
    return { downloaded, skipped, failed };
  }

  // ───────────────────────── Progetti e scaletta ─────────────────────────

  createProject(input: { name: string; brief?: string; aspectRatio?: string; styleNote?: string; budgetUsd?: number | null; sceneBudgetUsd?: number | null }): Project {
    const project = this.repo.createProject(input);
    // La cartella nasce subito, con le tre sottocartelle, così il progetto è visibile su disco.
    for (const kind of ["image", "audio", "video"] as const) mkdirSync(this.assetDir(project, kind), { recursive: true });
    // Ogni progetto nasce con la sua bibbia: impostazioni sincronizzate e sezioni libere da compilare.
    const created = this.requireProject(project.id);
    writeFileSync(this.biblePath(created), syncAutoBlock(defaultBible(created), renderAutoBlock(this.bibleAutoData(created.id))));
    return created;
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, "name" | "brief" | "aspectRatio" | "styleNote" | "budgetUsd" | "sceneBudgetUsd" | "geography" | "invariants">>,
    opts: { userApproval?: string } = {},
  ): Project {
    const current = this.requireProject(id);
    // Alzare (o togliere) un tetto di spesa lo decide l'utente, non chi genera.
    const raises = (next: number | null | undefined, now: number | null) =>
      next !== undefined && now !== null && (next === null || next > now);
    if (raises(patch.budgetUsd, current.budgetUsd)) this.requireUserApproval("Alzare il budget del progetto", opts.userApproval);
    if (raises(patch.sceneBudgetUsd, current.sceneBudgetUsd)) this.requireUserApproval("Alzare il tetto per scena", opts.userApproval);
    return this.repo.updateProject(id, patch);
  }

  /** Parole dell'utente che autorizzano una deroga; senza, l'operazione si ferma. */
  private requireUserApproval(what: string, userApproval?: string): string {
    const words = userApproval?.trim() ?? "";
    if (words.length < 2) {
      throw new StudioError(
        "user_approval_required",
        `${what} lo decide l'utente: chiediglielo e riporta in userApproval le sue parole testuali. Non decidere al suo posto.`,
      );
    }
    return words;
  }

  /**
   * Finché l'utente non ha approvato una clip di un modello in questo progetto, quel modello fa
   * una prova alla volta: una sola variante, e niente nuove clip mentre una prova attende giudizio.
   * Evita di lanciare 7 clip insieme su un modello mai provato (14/12/2026).
   */
  private checkPilot(projectId: string, modelId: string, count: number): void {
    const scenes = this.repo.listScenes(projectId);
    const approvedClipIds = new Set(scenes.map((s) => s.approvedClipId).filter((x): x is string => Boolean(x)));
    const clips = this.repo.listGenerations({ projectId, stage: "clip" }).filter((g) => g.modelId === modelId);
    if (clips.some((g) => g.assetId && approvedClipIds.has(g.assetId))) return;
    if (count > 1) {
      throw new StudioError("pilot_required", `${modelId} non ha ancora una clip approvata in questo progetto: genera una sola prova (count 1) e falla vedere all'utente.`);
    }
    const pending = clips.filter((g) => g.status === "running" || (g.status === "succeeded" && g.assetId && this.repo.getAsset(g.assetId)));
    if (pending.length) {
      throw new StudioError(
        "pilot_required",
        `${modelId} non ha ancora una clip approvata in questo progetto e c'è già una prova in attesa (${pending.map((g) => g.id.slice(0, 8)).join(", ")}). ` +
          `Falla controllare e approvare all'utente, oppure cancellala se è sbagliata, prima di lanciarne altre.`,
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

  // ───────────────────────── Bibbia di progetto ─────────────────────────

  /** Restituisce la bibbia del progetto (la crea se manca) dopo aver riallineato il blocco automatico. */
  async getBible(projectId: string): Promise<{ path: string; sections: string[]; markdown: string }> {
    const project = this.requireProject(projectId);
    const path = this.biblePath(project);
    let md = existsSync(path) ? await readFile(path, "utf8") : defaultBible(project);
    md = syncAutoBlock(md, renderAutoBlock(this.bibleAutoData(projectId)));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, md);
    return { path, sections: listSections(md), markdown: md };
  }

  /**
   * Aggiorna la bibbia. Con `section` scrive solo quella sezione (replace o append, la crea se manca);
   * senza `section` sostituisce o estende l'intero documento. Il blocco automatico viene sempre rigenerato.
   */
  async updateBible(
    projectId: string,
    input: { section?: string; content: string; mode?: "replace" | "append" },
  ): Promise<{ path: string; sections: string[]; section: string | null }> {
    const { path, markdown } = await this.getBible(projectId);
    let md: string;
    if (input.section) md = setSection(markdown, input.section, input.content, input.mode ?? "replace");
    else if (input.mode === "append") md = `${markdown.replace(/\s*$/, "")}\n\n${input.content.trim()}\n`;
    else md = input.content;
    md = syncAutoBlock(md, renderAutoBlock(this.bibleAutoData(projectId)));
    await writeFile(path, md);
    return { path, sections: listSections(md), section: input.section ? getSection(md, input.section) : null };
  }

  /** Valida e salva la scaletta, sostituendo le scene esistenti. Verifica che ogni @handle esista. */
  saveStoryboard(projectId: string, storyboard: unknown): ProjectSummary {
    const project = this.requireProject(projectId);
    const parsed = StoryboardSchema.safeParse(storyboard);
    if (!parsed.success) {
      throw new StudioError("invalid_input", `Scaletta non valida: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    const sb = parsed.data;
    const problems: string[] = [];
    sb.scenes.forEach((s, i) => {
      const { unknown } = resolveMentions(sceneTexts(s), this.lookupIn(projectId));
      if (unknown.length) problems.push(`scena ${i + 1} ("${s.title}"): ${unknown.map((u) => "@" + u).join(", ")}`);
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
   * Revisione di regia della scaletta: cosa manca, cosa rischia di venire male, cosa non torna
   * tra le scene, più lo stato di continuità iniziale e finale di ogni inquadratura.
   */
  reviewStoryboard(projectId: string): { issues: DirectionIssue[]; states: (ShotState & { scene: number; title: string })[] } {
    const project = this.requireProject(projectId);
    const scenes = this.repo.listScenes(projectId);
    const result = this.directionReview(project, scenes);
    return { ...result, issues: [...result.issues, ...this.rulesReview(project, scenes)] };
  }

  /** Regole di casa (config/rules.json), lette una volta. */
  houseRules(): HouseRule[] {
    if (!this.houseRulesCache) this.houseRulesCache = loadHouseRules(this.paths.rulesConfigPath ?? join(this.paths.rootDir, "config", "rules.json"));
    return this.houseRulesCache;
  }
  private houseRulesCache: HouseRule[] | null = null;

  /**
   * Tutte le regole che valgono per un progetto: di casa, degli element citati, del progetto.
   * Con sceneId: i controlli obbligatori che il giudice farà su quella scena.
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
    if (!scene) throw new StudioError("not_found", `Scena non trovata: ${opts.sceneId}`);
    return { ...out, checks: checkRules(this.houseRules(), this.onLocation(project, scene), scene, this.sceneElements(scene), opts.target ?? "keyframe") };
  }

  /** Controlli sulle regole: progetto senza regole fisse, element ricorrenti senza regole o con una sola vista. */
  private rulesReview(project: Project, scenes: Scene[]): DirectionIssue[] {
    const issues: DirectionIssue[] = [];
    if (scenes.length >= 3 && !project.invariants.length) {
      issues.push({
        scene: null,
        severity: "warning",
        code: "no_invariants",
        message: "Il progetto non ha regole fisse: niente impedisce che lato di guida, corsia o orientamento cambino tra le scene.",
        suggestion: "update_project con invariants: frasi in inglese verificabili a vista (lato del volante, corsia e lato della sosta, verso del muso, lato della tracolla).",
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
          message: `@${el.handle} compare in ${at.length} scene (${at.join(", ")}) senza regole fisse.`,
          suggestion: `upsert_element con rules: i dettagli che non devono mai cambiare (per un'auto il lato del volante, per una borsa il lato della tracolla e il motivo).`,
        });
      }
      if (el.kind === "prop" && el.images.length < 2) {
        issues.push({
          scene: null,
          severity: "warning",
          code: "single_view_reference",
          message: `@${el.handle} ha una sola immagine di riferimento ed è usato in ${at.length} scene: il modello può specchiarlo o inventare il lato che non vede.`,
          suggestion: "Aggiungi viste dai lati che le scene inquadrano (laterale, tre quarti posteriore, dall'alto) con add_asset_to_element.",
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

  /** Il progetto visto da una scena: senza geografia né regole fisse se la scena è in un altro luogo. */
  private onLocation(project: Project, scene: Scene): Project {
    return scene.useGeography === false ? { ...project, geography: "", invariants: [] } : project;
  }

  /** Element citati nei testi di una scena. */
  private sceneElements(scene: Scene): Element[] {
    return resolveMentions(sceneTexts(scene), this.lookupIn(scene.projectId)).elements;
  }

  /**
   * Animatic economico: un'unica immagine a griglia con le scene in ordine (una vignetta per scena),
   * personaggi e location bloccati dalle immagini di riferimento degli element. Da approvare prima dei keyframe.
   */
  async storyboardGrid(projectId: string, opts: { sceneIds?: string[]; model?: string; maxCostUsd?: number } = {}): Promise<Generation[]> {
    const project = this.requireProject(projectId);
    const all = this.repo.listScenes(projectId);
    const scenes = opts.sceneIds?.length ? all.filter((s) => opts.sceneIds!.includes(s.id)) : all;
    if (!scenes.length) throw new StudioError("invalid_input", "Nessuna scena da mettere nella griglia.");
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

  /** Invia la richiesta al provider e restituisce subito le generazioni "in corso". */
  async generate(sceneId: string, stage: Stage, opts: GenerateOptions = {}): Promise<Generation[]> {
    if (stage === "clip" && opts.chainFromPrevious && !opts.startAssetId) {
      // Ultimo frame della clip precedente come primo frame di questa: la camera prosegue senza salti.
      const prev = this.previousScene(this.requireScene(sceneId));
      if (this.models.config.qa.clip.length) {
        const qa = this.qaStatus(prev.approvedClipId!);
        if (qa.verdict === "fail") {
          throw new StudioError("qa_failed", `La clip precedente "${prev.title}" è stata bocciata dal controllo di qualità: correggila prima di concatenare la scena successiva.`);
        }
        if ((qa.verdict === "none" || qa.verdict === "pending") && !opts.allowUncheckedStart) {
          throw new StudioError(
            "qa_required",
            `La clip precedente "${prev.title}" non ha un controllo QA passato: esegui analyze prima di usare chainFromPrevious, oppure usa allowUncheckedStart per una prova esplicita.`,
          );
        }
      }
      opts = { ...opts, startAssetId: (await this.extractFrame(prev.approvedClipId!, "last")).id };
    }
    const prepared = this.prepare(sceneId, stage, opts);
    const count = Math.max(1, Math.min(4, opts.count ?? 1));
    const estimate = this.toEstimate(prepared, count);

    if (opts.maxCostUsd !== undefined && estimate.totalUsd > opts.maxCostUsd) {
      throw new StudioError(
        "budget_exceeded",
        `Costo stimato ${fmt(estimate.totalUsd)} oltre il tetto per questa chiamata (${fmt(opts.maxCostUsd)}). Nessuna richiesta inviata.`,
      );
    }
    if (opts.allowOverBudget) this.requireUserApproval("Superare il budget", opts.userApproval);
    if (prepared.project.budgetUsd !== null && !opts.allowOverBudget && estimate.spentUsd + estimate.totalUsd > prepared.project.budgetUsd) {
      throw new StudioError(
        "budget_exceeded",
        `Budget del progetto superato: speso ${fmt(estimate.spentUsd)} + stima ${fmt(estimate.totalUsd)} > budget ${fmt(prepared.project.budgetUsd)}. Nessuna richiesta inviata. Solo l'utente può alzare il budget.`,
      );
    }
    const sceneCap = prepared.project.sceneBudgetUsd;
    if (sceneCap !== null && !opts.allowOverBudget) {
      const sceneSpent = this.repo.sceneSpentUsd(prepared.scene.id);
      if (sceneSpent + estimate.totalUsd > sceneCap) {
        throw new StudioError(
          "scene_budget_exceeded",
          `La scena "${prepared.scene.title}" ha già speso ${fmt(sceneSpent)} su un tetto di ${fmt(sceneCap)} (stima ${fmt(estimate.totalUsd)}). ` +
            `Non rigenerare: ripensa l'inquadratura (dividi l'azione in inquadrature più brevi, cambia modello o punto di vista) e chiedi all'utente se alzare il tetto.`,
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
   * Immagine libera, fuori dalla scaletta: ritocchi mirati di un asset (passato come primo riferimento)
   * o immagini di riferimento per gli elements. Il prompt va al modello così com'è: niente descrizioni
   * degli element né nota di stile, salvo includeStyle. Gli elementHandles aggiungono solo le loro immagini.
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
    if (scene && scene.projectId !== project.id) throw new StudioError("invalid_input", `La scena ${scene.id} appartiene a un altro progetto.`);
    const model = this.models.get(input.model ?? this.models.config.defaults.keyframe);
    if (model.kind !== "image") throw new StudioError("model_error", `Il modello "${model.id}" non produce immagini.`);
    const provider = this.providerFor(model);
    const refAssets = (input.referenceAssetIds ?? []).map((id) => this.requireAssetIn(project.id, id, "image"));
    const elements = (input.elementHandles ?? []).map((h) => {
      const el = this.lookupIn(project.id)(normalizeHandle(h));
      if (!el) throw this.unknownElementError(["@" + normalizeHandle(h)], false, project.id);
      return el;
    });
    const canRef = Boolean(model.input.referenceImages);
    if ((refAssets.length || elements.length) && !canRef) {
      throw new StudioError("model_error", `Il modello ${model.id} non accetta immagini di riferimento.`);
    }
    const max = model.maxReferenceImages ?? 4;
    if (refAssets.length > max) throw new StudioError("invalid_input", `Troppi asset di riferimento: massimo ${max} per ${model.id}.`);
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
      throw new StudioError("budget_exceeded", `Costo stimato ${fmt(totalUsd)} oltre il tetto per questa chiamata (${fmt(input.maxCostUsd)}). Nessuna richiesta inviata.`);
    }
    if (input.allowOverBudget) this.requireUserApproval("Superare il budget", input.userApproval);
    if (project.budgetUsd !== null && !input.allowOverBudget && spentUsd + totalUsd > project.budgetUsd) {
      throw new StudioError("budget_exceeded", `Budget del progetto superato: speso ${fmt(spentUsd)} + stima ${fmt(totalUsd)} > budget ${fmt(project.budgetUsd)}. Nessuna richiesta inviata.`);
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

  /** Interroga il provider per le generazioni in corso e salva i risultati in locale. */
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

  /** Come refresh, ma attende (con interrogazioni periodiche) fino a `timeoutS` secondi. */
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
   * Sceglie l'asset di una scena per una fase. Accetta l'id di un asset (generato o caricato)
   * oppure quello di una generazione riuscita. Una clip parte dal keyframe approvato.
   */
  approve(sceneId: string, stage: Stage, id: string, opts: { overrideReason?: string; userApproval?: string } = {}): Scene {
    const scene = this.requireScene(sceneId);
    let asset = this.repo.getAsset(id);
    if (!asset) {
      const gen = this.repo.getGeneration(id);
      if (gen) {
        if (gen.sceneId !== scene.id) throw new StudioError("invalid_input", `La generazione ${id} non appartiene alla scena ${sceneId}.`);
        if (gen.status !== "succeeded") throw new StudioError("invalid_input", `La generazione ${id} non è ancora completata (stato: ${gen.status}).`);
        asset = this.repo.getAssetByGeneration(gen.id);
      }
    }
    if (!asset) throw new StudioError("not_found", `Asset o generazione non trovati: ${id}`);
    if (asset.projectId !== scene.projectId) throw new StudioError("invalid_input", `L'asset "${asset.name}" appartiene a un altro progetto.`);
    const expected = ASSET_KIND_FOR_STAGE[stage];
    if (asset.kind !== expected) {
      throw new StudioError("invalid_input", `L'asset "${asset.name}" è di tipo ${asset.kind}, ma la fase "${stage}" richiede ${expected}.`);
    }
    if (stage === "keyframe" || stage === "clip") {
      // Un asset bocciato dal controllo di qualità non passa, salvo deroga motivata dell'utente.
      const qa = this.qaStatus(asset.id);
      if ((qa.verdict === "fail" || qa.verdict === "pending") && !opts.overrideReason?.trim()) {
        const lines = qa.issues.slice(0, 6).map((i) => `- [${i.judgeId}, ${i.severity}] ${i.description}`);
        throw new StudioError(
          "qa_failed",
          qa.verdict === "pending"
            ? `Il controllo di qualità di "${asset.name}" è ancora in corso: attendi l'esito (check_qa) prima di approvare.`
            : `Il controllo di qualità ha bocciato "${asset.name}":\n${lines.join("\n")}\nRigenera, oppure approva con overrideReason se l'utente accetta il difetto.`,
        );
      }
      if (opts.overrideReason?.trim() && qa.verdict !== "pass") {
        const words = this.requireUserApproval("Approvare in deroga ai giudici", opts.userApproval);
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

  // ───────────────────────── Controlli di qualità ─────────────────────────

  /**
   * Lancia i giudici su un keyframe (immagine) o una clip (video), con l'intento preso dalla scaletta.
   * Attende fino a `waitSeconds` (default 40); se non bastano, l'esito si legge con checkQa.
   */
  async analyze(input: { assetId: string; sceneId?: string; judges?: string[]; waitSeconds?: number; contactSheet?: boolean }): Promise<QaReport> {
    const asset = this.resolveAsset(input.assetId);
    const target: ReviewTarget | null = asset.kind === "image" ? "keyframe" : asset.kind === "video" ? "clip" : null;
    if (!target) throw new StudioError("invalid_input", `Il controllo vale per immagini e video, non per ${asset.kind}.`);
    const scene = this.sceneForAsset(asset, input.sceneId);
    const project = this.requireProject(asset.projectId);
    const judges = this.judgesFor(target, input.judges);
    const ctx = await this.judgeContext(project, scene, target);
    const batchId = randomUUID();
    const notes: string[] = [];

    const sheet =
      target === "clip" && input.contactSheet !== false
        ? this.contactSheetFor(project, scene, asset).catch((e) => {
            notes.push(`Foglio provini non creato: ${(e as Error).message}`);
            return null;
          })
        : Promise.resolve(null);

    for (const judge of judges) {
      if (judge.media !== asset.kind) {
        notes.push(`Giudice ${judge.id} saltato: valuta ${judge.media}, non ${asset.kind}.`);
        continue;
      }
      const provider = this.providerForJudge(judge);
      // I giudici di immagini ricevono anche le immagini dei prodotti, per confrontarli davvero.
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
   * Controlla un taglio: ultimo frame della clip approvata della scena precedente contro il primo
   * frame della clip approvata di questa scena. Serve ffmpeg.
   */
  async checkCut(input: { sceneId: string; judges?: string[]; waitSeconds?: number }): Promise<QaReport> {
    const scene = this.requireScene(input.sceneId);
    const prev = this.previousScene(scene);
    if (!scene.approvedClipId) throw new StudioError("invalid_input", `La scena "${scene.title}" non ha una clip approvata.`);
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
        notes.push(`Giudice ${judge.id} saltato: per i tagli servono giudici di immagini.`);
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

  /** Aggiorna i controlli in corso e restituisce l'esito di un gruppo (batchId) o dell'ultimo controllo di un asset. */
  async checkQa(input: { batchId?: string; assetId?: string; waitSeconds?: number }): Promise<QaReport> {
    let batchId = input.batchId;
    if (!batchId) {
      if (!input.assetId) throw new StudioError("invalid_input", "Indica batchId o assetId.");
      const asset = this.resolveAsset(input.assetId);
      batchId = this.repo.listReviews({ assetId: asset.id }).find((r) => r.judgeId !== "override")?.batchId;
      if (!batchId) throw new StudioError("not_found", `Nessun controllo di qualità per "${asset.name}": lancia analyze.`);
    }
    await this.waitReviews(batchId, input.waitSeconds ?? 0);
    return this.qaReport(batchId, null, []);
  }

  /** Esito dell'ultimo controllo di un asset (keyframe o clip), tenendo conto delle deroghe. */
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

  /** Estrae un fotogramma da una clip e lo salva come asset immagine (es. l'ultimo, per concatenare). */
  async extractFrame(assetId: string, at: "first" | "last" | number = "last"): Promise<Asset> {
    const video = this.resolveAsset(assetId);
    if (video.kind !== "video") throw new StudioError("invalid_input", `"${video.name}" non è un video.`);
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

  /** Aggiunge al progetto un file locale o un URL. Il file viene copiato nella cartella del progetto. */
  async importAsset(input: {
    projectId: string;
    /** Percorso di un file sul computer (anche con ~) oppure un URL http(s). */
    source: string;
    name?: string;
    description?: string;
    tags?: string[];
    /** Se omesso, si ricava dal tipo del file. */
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
        throw new StudioError("not_found", `File non trovato: ${src}`);
      }
      if (!st.isFile()) throw new StudioError("invalid_input", `${src} non è un file.`);
      ext = extname(src).toLowerCase() || ".bin";
      mime = mimeFor(`x${ext}`);
      defaultName = basename(src, extname(src));
    }
    const kind = input.kind ?? kindFromMime(mime);
    if (!kind) {
      throw new StudioError("invalid_input", `Non riesco a capire se il file è un'immagine, un audio o un video (${mime}). Indica il tipo con il campo kind.`);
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

  /** Cambia nome, descrizione o tag. Se il nome cambia, anche il file prende il nuovo nome. */
  async updateAsset(id: string, patch: { name?: string; description?: string; tags?: string[] }): Promise<Asset> {
    const before = this.requireAsset(id);
    if (patch.name !== undefined && !patch.name.trim()) throw new StudioError("invalid_input", "Il nome non può essere vuoto.");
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

  /** Allinea il nome del file al nome dell'asset. Non fa nulla se il file manca o il nome è già giusto. */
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
   * Toglie l'asset dal progetto e dalle approvazioni delle scene. Il file caricato viene rimosso;
   * quello generato resta, perché appartiene alla generazione (storico dei costi).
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

  /** Element proprietario dell'immagine, verificando che sia quello indicato dall'handle. */
  private elementOfImage(handle: string, imageId: string): Element {
    const h = normalizeHandle(handle);
    const element = this.repo.getElementByImage(imageId);
    if (!element || element.handle !== h) {
      throw new StudioError("not_found", `L'immagine ${imageId} non appartiene a @${h}.`);
    }
    return element;
  }

  /** Toglie un'immagine di riferimento da un element (es. una vista sbagliata che confonde il modello). */
  removeElementImage(handle: string, imageId: string): Element {
    const element = this.elementOfImage(handle, imageId);
    this.repo.deleteElementImage(imageId);
    return this.repo.getElementById(element.id)!;
  }

  /** Aggiorna il ruolo semantico di una reference senza sostituire il file. */
  updateElementImageRole(handle: string, imageId: string, role: ElementImage["role"]): Element {
    const element = this.elementOfImage(handle, imageId);
    this.repo.updateElementImageRole(element.id, imageId, role);
    return this.repo.getElementById(element.id)!;
  }

  /** Usa un'immagine del progetto come riferimento dell'element di quel progetto. Il file viene copiato. */
  async addAssetToElement(handle: string, assetId: string, role: ElementImage["role"] = "extra"): Promise<Element> {
    const asset = this.requireAsset(assetId);
    const h = normalizeHandle(handle);
    const element = this.lookupIn(asset.projectId)(h);
    if (!element) throw this.unknownElementError(["@" + h], false, asset.projectId);
    if (asset.kind !== "image") throw new StudioError("invalid_input", `L'asset "${asset.name}" è di tipo ${asset.kind}: per un element serve un'immagine.`);
    let localPath: string | null = null;
    if (asset.localPath && existsSync(join(this.paths.dataDir, asset.localPath))) {
      const dest = join(this.paths.elementsDir, element.handle, `asset-${randomUUID()}${extname(asset.localPath) || ".png"}`);
      await mkdir(join(this.paths.elementsDir, element.handle), { recursive: true });
      await copyFile(join(this.paths.dataDir, asset.localPath), dest);
      localPath = relative(this.paths.dataDir, dest);
    }
    if (!localPath && !asset.url && !asset.hostedUrl) {
      throw new StudioError("invalid_input", `L'asset "${asset.name}" non ha ancora un file: attendi la fine della generazione.`);
    }
    this.repo.addElementImage(element.id, { url: asset.url, localPath, hostedUrl: asset.hostedUrl, role, assetId: asset.id });
    return this.repo.getElementById(element.id)!;
  }

  /** Copia il progetto in una cartella autonoma: scene con gli asset approvati, storyboard.md e project.json. */
  exportProject(projectId: string, opts: ExportOptions = {}): Promise<ExportResult> {
    return exportProject(this, projectId, opts);
  }

  /** Percorso assoluto e tipo MIME del file di un asset. */
  getAssetMedia(assetId: string): { asset: Asset; absPath: string | null; mimeType: string | null } {
    const asset = this.requireAsset(assetId);
    if (!asset.localPath) return { asset, absPath: null, mimeType: null };
    const absPath = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
    return { asset, absPath, mimeType: asset.mime ?? mimeFor(absPath) };
  }

  /** Percorso assoluto e tipo MIME del file di una generazione completata. */
  getMedia(generationId: string): { generation: Generation; absPath: string | null; mimeType: string | null } {
    const generation = this.repo.getGeneration(generationId);
    if (!generation) throw new StudioError("not_found", `Generazione non trovata: ${generationId}`);
    if (!generation.outputPath) return { generation, absPath: null, mimeType: null };
    const absPath = isAbsolute(generation.outputPath) ? generation.outputPath : join(this.paths.dataDir, generation.outputPath);
    return { generation, absPath, mimeType: mimeFor(absPath) };
  }

  // ───────────────────────── Interni ─────────────────────────

  private prepare(sceneId: string, stage: Stage, opts: GenerateOptions): Prepared {
    const scene = this.requireScene(sceneId);
    const project = this.requireProject(scene.projectId);
    const kind = STAGE_KIND[stage];
    const defaults = this.models.config.defaults;
    const modelId =
      opts.model ??
      (stage === "keyframe"
        ? (this.models.config.routing.keyframe?.[scene.shotType] ?? defaults.keyframe)
        : stage === "clip"
          ? this.clipModelId(scene, opts.quality ?? "draft")
          : stage === "voiceover"
            ? defaults.voiceover
            : defaults.sfx);
    const model = this.models.get(modelId);
    if (model.kind !== kind) {
      throw new StudioError("model_error", `Il modello "${model.id}" produce ${model.kind}, ma la fase "${stage}" richiede ${kind}.`);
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
      if (refAssets.length && !canRef) warnings.push(`Il modello ${model.id} non accetta immagini di riferimento: gli asset indicati sono ignorati.`);
      const usedAssets = canRef ? refAssets.slice(0, max) : [];
      if (canRef && refAssets.length > usedAssets.length) {
        warnings.push(`Asset di riferimento oltre il limite del modello (${max}): ne uso ${usedAssets.length}.`);
      }
      const picks = canRef ? pickReferences(elements, max - usedAssets.length, referenceRolesForScene(scene)) : [];
      const total = elements.reduce((n, e) => n + e.images.length, 0);
      if (canRef && total > picks.length) {
        warnings.push(`Alcune immagini di riferimento non sono state inviate (limite del modello: ${max}).`);
      }
      const withoutImages = elements.filter((e) => e.images.length === 0).map((e) => e.name);
      if (withoutImages.length) warnings.push(`Element senza immagine di riferimento: ${withoutImages.join(", ")}.`);
      const { prompt, dropped } = fitSections(
        sections,
        (t) =>
          renderPrompt({
            text: t, elements, styleNote: project.styleNote, includeNotes: true, references: picks,
            extraReferences: usedAssets.map((a) => ({ name: a.name, description: a.description })),
          }),
        model.maxPromptChars,
      );
      if (dropped.length) warnings.push(`Prompt troppo lungo per ${model.id}: tolte le sezioni ${dropped.join(", ")}.`);
      return {
        scene, project, model, stage, kind, prompt, warnings,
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
        // L'ultimo frame della clip precedente viene estratto al momento dell'invio.
        const prev = this.previousScene(scene);
        warnings.push(`Parto dall'ultimo frame della clip approvata della scena ${prev.position}.`);
      } else if (scene.approvedKeyframeId) {
        startAsset = this.repo.getAsset(scene.approvedKeyframeId);
        fromKeyframe = true;
      } else {
        // Non scegliere automaticamente l'ultimo keyframe riuscito: potrebbe essere
        // una variante non controllata o appartenere a una versione precedente dello shot.
        throw new StudioError(
          "invalid_input",
          `La scena "${scene.title}" non ha un keyframe approvato: controlla e approvalo prima della clip, oppure indica startAssetId esplicitamente.`,
        );
      }
      if (!startAsset && !chainPending) {
        throw new StudioError("invalid_input", `La scena "${scene.title}" non ha un keyframe: generalo e approvalo (o indica startAssetId) prima di creare la clip.`);
      }
      if (startAsset && this.models.config.qa.keyframe.length) {
        // Una clip costa molto più di un controllo: non si parte da un'immagine
        // bocciata, pendente o mai controllata senza un opt-in esplicito.
        const qa = this.qaStatus(startAsset.id);
        if (qa.verdict === "fail") {
          throw new StudioError("qa_failed", `Il keyframe "${startAsset.name}" è stato bocciato dal controllo di qualità: rigeneralo o approvalo con una deroga prima di spendere per la clip.`);
        }
        if ((qa.verdict === "none" || qa.verdict === "pending") && !opts.allowUncheckedStart) {
          throw new StudioError(
            "qa_required",
            `Il keyframe "${startAsset.name}" non ha un controllo QA passato: esegui analyze e approvalo, oppure usa allowUncheckedStart solo per una prova esplicita.`,
          );
        }
        if (opts.allowUncheckedStart && qa.verdict !== "pass" && qa.verdict !== "overridden") {
          warnings.push(`Parto da "${startAsset.name}" senza QA passato per esplicita richiesta (allowUncheckedStart).`);
        }
      }
      let endAsset: Asset | null = null;
      if (opts.endAssetId) {
        if (!model.input.endImage) throw new StudioError("model_error", `Il modello ${model.id} non accetta un frame finale: scegline uno con endImage in config/models.json.`);
        endAsset = this.requireAssetIn(project.id, opts.endAssetId, "image");
      }
      const start = startAsset;
      // Gli element della clip sono quelli citati nei testi della scena; le loro regole sono già
      // state verificate sul keyframe e non entrano nel prompt video (vedi clipSections).
      const elements = this.sceneElements(scene);
      const referenceMode = Boolean(model.input.referenceImages && !model.input.startImage);
      const extraReferenceAssets = referenceMode
        ? (opts.referenceAssetIds ?? []).map((id) => this.requireProjectAsset(project.id, id))
        : [];
      const extraImageAssets = extraReferenceAssets.filter((asset) => asset.kind === "image");
      const extraVideoAssets = extraReferenceAssets.filter((asset) => asset.kind === "video");
      const extraAudioAssets = extraReferenceAssets.filter((asset) => asset.kind === "audio");
      const label = (n: number) => model.referenceLabel.replace("{n}", String(n));
      // Al massimo due viste per element: troppe immagini (es. tre foto della borsa, una appesa per un
      // solo manico) confondono il modello più di quanto aiutino.
      const maxPicks = Math.max(0, Math.min((model.maxReferenceImages ?? 30) - 1 - extraImageAssets.length, elements.length * 2));
      const referencePicks = referenceMode ? pickReferences(elements, maxPicks, referenceRolesForScene(scene)) : [];
      const labelsByElement = new Map<string, string[]>();
      referencePicks.forEach((pick, index) => {
        labelsByElement.set(pick.element.id, [...(labelsByElement.get(pick.element.id) ?? []), label(index + 2)]);
      });
      // Modelli con soggetti propri (es. Kling): gli element citati con immagini diventano @Element1, @Element2...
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
      // Un prodotto che nella scena viene preso, spostato o rivelato deve arrivare al modello come
      // riferimento (o come ultimo frame): altrimenti il modello lo vede solo nel primo frame,
      // spesso parziale, e ne inventa il resto (S7: borsa diversa appena sollevata dal sedile).
      // Contano solo i cambi veri (da uno stato a un altro), non lo stato dichiarato per la prima volta.
      const props = elements.filter((e) => e.kind === "prop" && e.images.length);
      const propSeen = (e: Element) =>
        (referenceMode && referencePicks.some((p) => p.element.id === e.id)) || subjects.some((s) => s.id === e.id);
      const blind = props.filter((e) => !propSeen(e));
      const realChanges = this.sceneState(scene).changes.filter((c) => c.from !== null);
      // Un prodotto cambia stato se la scena lo cita (@handle) nell'azione o nella fine, oppure se
      // un cambio di continuità lo nomina. Gli altri prodotti in campo restano come nel primo frame.
      const handled = (e: Element) => extractMentions([scene.motionPrompt, scene.actionEnd].join("\n")).includes(e.handle);
      const named = (e: Element) =>
        realChanges.some((c) => [c.key, c.from ?? "", c.to].some((t) => t.toLowerCase().includes(e.handle)));
      const changing = blind.filter((e) => handled(e) || named(e));
      if (changing.length && !endAsset && !opts.allowNoProductReference) {
        throw new StudioError(
          "reference_required",
          `In "${scene.title}" ${changing.map((e) => "@" + e.handle).join(", ")} cambia stato, ma ${model.id} lo vede solo nel primo frame e ne inventerà il resto. ` +
            `Passa endAssetId con un ultimo frame in cui il prodotto è corretto, oppure dividi l'azione in inquadrature più brevi. ` +
            `Un modello a riferimenti (reference-to-video) non blocca il primo frame: usalo solo su scelta esplicita dell'utente.`,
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
      const limit = Math.min(model.maxPromptChars ?? CLIP_PROMPT_MAX, CLIP_PROMPT_MAX);
      const { prompt, dropped } = fitSections(
        sections,
        // Niente nota di stile: lo stile è già nel primo frame, e quei caratteri servono all'azione.
        (t) => renderPrompt({ text: t, elements, includeNotes: false, mentionLabel }),
        limit,
      );
      if (dropped.length) warnings.push(`Prompt troppo lungo per ${model.id}: tolte le sezioni ${dropped.join(", ")}.`);
      const effective = resolveDuration(model, scene.durationS);
      if (effective !== undefined && Math.abs(effective - scene.durationS) > 0.01) {
        warnings.push(`Durata scena ${scene.durationS}s, il modello produrrà ${effective}s.`);
      }
      return {
        scene, project, model, stage, kind, prompt, warnings,
        referenceCount: referenceMode ? referencePicks.length + extraImageAssets.length + extraVideoAssets.length + extraAudioAssets.length + 1 : subjects.length,
        parentAssetId: start?.id ?? null,
        estimateRequest: { prompt, durationS: scene.durationS },
        buildRequest: async () => {
          if (!start) throw new StudioError("invalid_input", "Manca l'immagine di partenza della clip.");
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
      if (!scene.voiceover.trim()) throw new StudioError("invalid_input", `La scena "${scene.title}" non ha testo di voiceover.`);
      const { elements } = resolveMentions([scene.visualPrompt], this.lookupIn(project.id));
      const voice = opts.voice ?? elements.find((e) => e.voiceId)?.voiceId ?? defaults.voice;
      const req: GenerationRequest = { text: scene.voiceover, voice };
      return { scene, project, model, stage, kind, prompt: scene.voiceover, warnings, referenceCount: 0, parentAssetId: null, estimateRequest: req, buildRequest: async () => req };
    }

    if (!scene.sfx.trim()) throw new StudioError("invalid_input", `La scena "${scene.title}" non ha una descrizione degli effetti sonori.`);
    const req: GenerationRequest = { text: scene.sfx, durationS: scene.durationS };
    return { scene, project, model, stage, kind, prompt: scene.sfx, warnings, referenceCount: 0, parentAssetId: null, estimateRequest: req, buildRequest: async () => req };
  }

  /** Modello della clip: indicato a mano > routing per tipo di inquadratura > default. */
  private clipModelId(scene: Scene, quality: "draft" | "final"): string {
    const r = this.models.config.routing;
    const d = this.models.config.defaults;
    return quality === "final" ? (r.clipFinal?.[scene.shotType] ?? d.clipFinal) : (r.clip?.[scene.shotType] ?? d.clip);
  }

  private previousScene(scene: Scene): Scene {
    const scenes = this.repo.listScenes(scene.projectId);
    const prev = scenes.find((s) => s.position === scene.position - 1);
    if (!prev) throw new StudioError("invalid_input", `La scena "${scene.title}" è la prima: non c'è una scena precedente.`);
    if (!prev.approvedClipId) throw new StudioError("invalid_input", `La scena precedente ("${prev.title}") non ha una clip approvata.`);
    return prev;
  }

  /** Stato di continuità iniziale e finale di una scena (eredita dalle precedenti). */
  private sceneState(scene: Scene): ShotState {
    const scenes = this.repo.listScenes(scene.projectId);
    const states = shotStates(scenes);
    return states[scenes.findIndex((s) => s.id === scene.id)] ?? { start: {}, end: { ...scene.continuity }, changes: [] };
  }

  /** Invia una variante; se fallisce dopo che altre sono partite, lo dice indicando quelle in corso. */
  private async submitOrPartial(submit: () => Promise<{ requestId: string }>, sent: Generation[], count: number): Promise<string> {
    try {
      return (await submit()).requestId;
    } catch (e) {
      if (!sent.length) throw e;
      throw new StudioError(
        "partial_submit",
        `Inviate ${sent.length} varianti su ${count}, poi il provider ha rifiutato la successiva: ${(e as Error).message}\nGenerazioni già in corso (e a pagamento), da controllare con check_generations: ${sent.map((g) => g.id).join(", ")}.`,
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
    throw new StudioError("not_found", gen ? `La generazione ${id} non ha ancora un asset (stato: ${gen.status}).` : `Asset o generazione non trovati: ${id}`);
  }

  /** Scena a cui appartiene un asset: indicata, dalla generazione, dalle approvazioni o dall'asset di origine. */
  private sceneForAsset(asset: Asset, sceneId?: string): Scene {
    if (sceneId) {
      const s = this.requireScene(sceneId);
      if (s.projectId !== asset.projectId) throw new StudioError("invalid_input", `La scena ${sceneId} appartiene a un altro progetto.`);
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
    throw new StudioError("invalid_input", `Non so a quale scena appartiene "${asset.name}": indica sceneId.`);
  }

  private judgesFor(target: ReviewTarget, ids?: string[]): JudgeConfig[] {
    const list = ids?.length ? ids : this.models.config.qa[target];
    if (!list.length) throw new StudioError("model_error", `Nessun giudice configurato per "${target}": aggiungili in config/models.json (judges e qa).`);
    return list.map((id) => this.models.judge(id));
  }

  private providerForJudge(judge: JudgeConfig): MediaProvider {
    const p = this.providers[judge.provider];
    if (!p) throw new StudioError("model_error", `Nessun provider "${judge.provider}" configurato per il giudice ${judge.id}.`);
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

  private async judgeContext(project: Project, scene: Scene, target: ReviewTarget): Promise<JudgeContext> {
    const path = this.biblePath(project);
    const md = existsSync(path) ? await readFile(path, "utf8") : "";
    const scenes = this.repo.listScenes(project.id);
    const idx = scenes.findIndex((s) => s.id === scene.id);
    const state = shotStates(scenes)[idx] ?? { start: {}, end: {}, changes: [] };
    const products = this.sceneElements(scene)
      .filter((e) => e.kind === "prop")
      .map((e) => ({ name: e.name, description: e.description.slice(0, 400) }));
    return {
      target,
      brief: project.brief,
      geography: this.onLocation(project, scene).geography,
      invariants: checkRules(this.houseRules(), this.onLocation(project, scene), scene, this.sceneElements(scene), target),
      rules: (md && getSection(md, "Regole e divieti")) || "",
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
    if (!asset.localPath) throw new StudioError("invalid_input", `L'asset "${asset.name}" non ha un file locale (attendi la fine del download).`);
    const abs = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
    if (!existsSync(abs)) throw new StudioError("not_found", `File mancante per "${asset.name}": ${abs}`);
    return abs;
  }

  private async contactSheetFor(project: Project, scene: Scene, asset: Asset): Promise<string | null> {
    if (!asset.localPath) return null;
    const ffmpeg = await requireFfmpeg();
    const out = join(this.qaDir(project), `s${scene.position}-${slugify(asset.name) || asset.id}-provini.jpg`);
    return (await contactSheet(ffmpeg, this.absPath(asset), out)).path;
  }

  /** Interroga i giudici in corso e salva gli esiti. */
  private async refreshReviews(batchId: string): Promise<Review[]> {
    const reviews = this.repo.listReviews({ batchId });
    for (const r of reviews) {
      if (r.status !== "running" || !r.requestId || !r.endpoint) continue;
      const judge = this.models.listJudges().find((j) => j.id === r.judgeId);
      const provider = judge ? this.providers[judge.provider] : undefined;
      if (!judge || !provider) {
        this.repo.updateReview(r.id, { status: "failed", error: `Giudice ${r.judgeId} non più configurato.`, costUsd: 0 });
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
      const realCost = judge.output.costPath ? getPath(poll.data, judge.output.costPath) : undefined;
      this.repo.updateReview(r.id, {
        status: "done",
        verdict: parsed.verdict,
        issues: parsed.issues,
        raw: text,
        ...(typeof realCost === "number" ? { costUsd: Math.round(realCost * 10000) / 10000 } : {}),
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
    if (!first) throw new StudioError("not_found", `Controllo non trovato: ${batchId}`);
    const verdict = combineVerdicts(reviews);
    if (verdict === "pending") notes.push("Alcuni giudici non hanno ancora risposto: rileggi l'esito con check_qa.");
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
      warnings: p.warnings,
    };
  }

  private async refreshOne(gen: Generation): Promise<Generation> {
    const model = this.models.get(gen.modelId);
    const provider = this.providerFor(model);
    if (!gen.requestId) return this.fail(gen, "Generazione senza identificativo di richiesta.");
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
      // La generazione è riuscita (e costa): conserviamo l'URL e riproviamo al prossimo refresh.
      return this.repo.updateGeneration(gen.id, { error: `Download locale non riuscito: ${(e as Error).message}` });
    }
  }

  private fail(gen: Generation, error: string): Generation {
    const updated = this.repo.updateGeneration(gen.id, { status: "failed", error, costUsd: 0, finished: true });
    this.emit("generation", updated);
    return updated;
  }

  /** URL utilizzabile dal provider per un'immagine di un element (carica il file locale se serve). */
  private async hostedElementImage(provider: MediaProvider, imageId: string): Promise<string> {
    const owner = this.repo.getElementByImage(imageId);
    for (const el of owner ? [owner] : []) {
      const img = el.images.find((i) => i.id === imageId);
      if (!img) continue;
      if (img.hostedUrl) return img.hostedUrl;
      if (img.localPath) {
        const abs = join(this.paths.dataDir, img.localPath);
        if (existsSync(abs)) {
          const url = await provider.upload(abs);
          this.repo.setElementImageHosted(img.id, url);
          return url;
        }
      }
      if (img.url) return img.url;
      throw new StudioError("not_found", `L'immagine ${imageId} di @${el.handle} non ha né URL né file locale.`);
    }
    throw new StudioError("not_found", `Immagine element non trovata: ${imageId}`);
  }

  /** URL utilizzabile dal provider per un asset (carica il file locale se serve e ricorda l'URL). */
  private async hostedAsset(provider: MediaProvider, asset: Asset): Promise<string> {
    if (asset.hostedUrl) return asset.hostedUrl;
    if (asset.localPath) {
      const abs = isAbsolute(asset.localPath) ? asset.localPath : join(this.paths.dataDir, asset.localPath);
      if (existsSync(abs)) {
        const url = await provider.upload(abs);
        this.repo.updateAsset(asset.id, { hostedUrl: url });
        return url;
      }
    }
    if (asset.url) return asset.url;
    throw new StudioError("invalid_input", `L'asset "${asset.name}" non ha ancora un file utilizzabile.`);
  }

  /** Crea (una volta sola) l'asset di una generazione riuscita. */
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
          : `${scene ? `S${scene.position} ` : ""}${gen.params.freeform ? "immagine" : gen.stage} ${n}`,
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

  /** Nome della cartella del progetto in data/progetti/: nome leggibile, assegnato una volta sola. */
  private projectFolder(project: Project): string {
    if (project.folder) return project.folder;
    const taken = new Set(this.repo.listProjects().map((p) => p.folder).filter((f): f is string => Boolean(f)));
    const base = slugify(project.name) || "progetto";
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
    if (!a) throw new StudioError("not_found", `Asset non trovato: ${id}`);
    return a;
  }

  private requireAssetIn(projectId: string, id: string, kind: AssetKind): Asset {
    const a = this.requireAsset(id);
    if (a.projectId !== projectId) throw new StudioError("invalid_input", `L'asset "${a.name}" appartiene a un altro progetto.`);
    if (a.kind !== kind) throw new StudioError("invalid_input", `L'asset "${a.name}" è di tipo ${a.kind}, serve ${kind}.`);
    return a;
  }

  private requireProjectAsset(projectId: string, id: string): Asset {
    const a = this.requireAsset(id);
    if (a.projectId !== projectId) throw new StudioError("invalid_input", `L'asset "${a.name}" appartiene a un altro progetto.`);
    return a;
  }

  private providerFor(model: ModelConfig): MediaProvider {
    const p = this.providers[model.provider];
    if (!p) throw new StudioError("model_error", `Nessun provider "${model.provider}" configurato per il modello ${model.id}.`);
    return p;
  }

  private requireProject(id: string): Project {
    const p = this.repo.getProject(id);
    if (!p) throw new StudioError("not_found", `Progetto non trovato: ${id}`);
    return p;
  }

  private requireScene(id: string): Scene {
    const s = this.repo.getScene(id);
    if (!s) throw new StudioError("not_found", `Scena non trovata: ${id}`);
    return s;
  }

  private unknownElementError(items: string[], perScene = false, projectId?: string): StudioError {
    const own = projectId ? this.repo.listElements({ projectId }).map((e) => "@" + e.handle) : [];
    const library = this.repo.listElements({ projectId: null }).map((e) => "@" + e.handle);
    const what = perScene ? `Element inesistenti nella scaletta:\n- ${items.join("\n- ")}` : `Element inesistenti: ${items.join(", ")}`;
    const lines = [what];
    if (projectId) lines.push(`Element del progetto: ${own.join(", ") || "(nessuno)"}`);
    lines.push(`In libreria (si copiano nel progetto al primo uso, o con copy_element): ${library.join(", ") || "(nessuno)"}`);
    lines.push("Crea l'element nel progetto con upsert_element (projectId) o copialo da un altro progetto con copy_element.");
    return new StudioError("unknown_element", lines.join("\n"));
  }
}

/** Testi di una scena in cui possono comparire menzioni @handle. */
function sceneTexts(s: Partial<SceneInput>): string[] {
  return [s.visualPrompt, s.motionPrompt, s.camera, s.actionStart, s.actionEnd, ...Object.values(s.continuity ?? {}), ...(s.mustNot ?? [])].filter(
    (t): t is string => typeof t === "string",
  );
}

/** Corpo della richiesta per un giudice, secondo la mappatura del registro. */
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
