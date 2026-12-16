import { randomUUID } from "node:crypto";
import type { Db } from "./client.js";
import type {
  Asset,
  AssetKind,
  AssetSource,
  Element,
  ElementImage,
  ElementKind,
  Generation,
  GenerationKind,
  GenerationStatus,
  Blocking,
  ContinuityState,
  ProjectConfig,
  Project,
  Review,
  ReviewIssue,
  ReviewTarget,
  Scene,
  SceneStatus,
  ScreenDirection,
  ShotType,
  Stage,
  Transition,
  Verdict,
} from "../domain/types.js";

const now = () => new Date().toISOString();

export interface ElementInput {
  /** Owning project; null or absent = library. */
  projectId?: string | null;
  handle: string;
  name: string;
  kind: ElementKind;
  description: string;
  voiceId?: string | null;
  /** If omitted in an update, the ones already saved are kept. */
  rules?: string[];
  images?: { url?: string | null; localPath?: string | null; role?: ElementImage["role"] }[];
}

export interface SceneInput {
  title: string;
  durationS: number;
  visualPrompt: string;
  motionPrompt?: string;
  camera?: string;
  voiceover?: string;
  sfx?: string;
  shotType?: ShotType;
  actionStart?: string;
  actionEnd?: string;
  continuity?: ContinuityState;
  mustNot?: string[];
  transition?: Transition;
  screenDirection?: ScreenDirection | null;
  blocking?: Blocking | null;
  acting?: string;
  useGeography?: boolean;
  tags?: string[];
}

export interface ReviewFilter {
  projectId?: string;
  assetId?: string;
  batchId?: string;
  status?: Review["status"];
  ids?: string[];
}

export interface AssetFilter {
  projectId?: string;
  kind?: AssetKind;
  source?: AssetSource;
  tag?: string;
  /** Text searched in name, description and tags. */
  query?: string;
  ids?: string[];
}

export interface AssetInsert {
  projectId: string;
  kind: AssetKind;
  name: string;
  description?: string;
  tags?: string[];
  source: AssetSource;
  generationId?: string | null;
  parentAssetId?: string | null;
  mime?: string | null;
  localPath?: string | null;
  url?: string | null;
  hostedUrl?: string | null;
}

export interface GenerationFilter {
  projectId?: string;
  sceneId?: string;
  status?: GenerationStatus;
  stage?: Stage;
  ids?: string[];
}

interface ElementRow {
  id: string;
  project_id: string | null;
  handle: string;
  name: string;
  kind: ElementKind;
  description: string;
  voice_id: string | null;
  rules_json: string;
  created_at: string;
  updated_at: string;
}
interface ImageRow {
  id: string;
  element_id: string;
  url: string | null;
  local_path: string | null;
  hosted_url: string | null;
  role: ElementImage["role"];
  position: number;
  asset_id: string | null;
}
interface AssetRow {
  id: string;
  project_id: string;
  kind: AssetKind;
  name: string;
  description: string;
  tags_json: string;
  source: AssetSource;
  generation_id: string | null;
  parent_asset_id: string | null;
  mime: string | null;
  local_path: string | null;
  url: string | null;
  hosted_url: string | null;
  created_at: string;
  updated_at: string;
}
interface ProjectRow {
  id: string;
  name: string;
  brief: string;
  aspect_ratio: string;
  style_note: string;
  budget_usd: number | null;
  folder: string | null;
  geography: string;
  invariants_json: string;
  scene_budget_usd: number | null;
  config_json: string;
  created_at: string;
}
interface SceneRow {
  id: string;
  project_id: string;
  position: number;
  title: string;
  duration_s: number;
  visual_prompt: string;
  motion_prompt: string;
  camera: string;
  voiceover: string;
  sfx: string;
  approved_keyframe_id: string | null;
  approved_clip_id: string | null;
  approved_voiceover_id: string | null;
  approved_sfx_id: string | null;
  shot_type: ShotType;
  action_start: string;
  action_end: string;
  continuity_json: string;
  must_not_json: string;
  transition: Transition;
  screen_direction: ScreenDirection | null;
  blocking_json: string | null;
  acting: string;
  use_geography: number;
  tags_json: string;
}
interface ReviewRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  asset_id: string | null;
  related_asset_id: string | null;
  batch_id: string;
  target: ReviewTarget;
  judge_id: string;
  endpoint: string | null;
  request_id: string | null;
  prompt: string;
  status: Review["status"];
  verdict: Verdict | null;
  issues_json: string;
  raw: string | null;
  cost_usd: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}
interface GenerationRow {
  id: string;
  asset_id: string | null;
  project_id: string;
  scene_id: string | null;
  kind: GenerationKind;
  stage: Stage;
  provider: string;
  model_id: string;
  prompt: string;
  params_json: string;
  status: GenerationStatus;
  request_id: string | null;
  output_url: string | null;
  output_path: string | null;
  hosted_url: string | null;
  cost_usd: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

const APPROVAL_COLUMN: Record<Stage, string> = {
  keyframe: "approved_keyframe_id",
  clip: "approved_clip_id",
  voiceover: "approved_voiceover_id",
  sfx: "approved_sfx_id",
};

const GENERATION_SELECT = `SELECT g.*, (SELECT a.id FROM assets a WHERE a.generation_id = g.id) AS asset_id FROM generations g`;

export class Repository {
  constructor(private readonly db: Db) {}

  // ───────────────────────── Elements ─────────────────────────

  upsertElement(input: ElementInput): Element {
    const projectId = input.projectId ?? null;
    const existing = this.elementRow(input.handle, projectId);
    const ts = now();
    let id: string;
    if (existing) {
      id = existing.id;
      this.db
        .prepare("UPDATE elements SET name=?, kind=?, description=?, voice_id=?, rules_json=?, updated_at=? WHERE id=?")
        .run(
          input.name,
          input.kind,
          input.description,
          input.voiceId ?? existing.voice_id,
          input.rules ? JSON.stringify(input.rules) : existing.rules_json,
          ts,
          id,
        );
    } else {
      id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO elements (id, project_id, handle, name, kind, description, voice_id, rules_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(id, projectId, input.handle, input.name, input.kind, input.description, input.voiceId ?? null, JSON.stringify(input.rules ?? []), ts, ts);
    }
    if (input.images) this.replaceImages(id, input.images);
    return this.getElementById(id)!;
  }

  private elementRow(handle: string, projectId: string | null): ElementRow | undefined {
    return (
      projectId === null
        ? this.db.prepare("SELECT * FROM elements WHERE handle = ? AND project_id IS NULL").get(handle)
        : this.db.prepare("SELECT * FROM elements WHERE handle = ? AND project_id = ?").get(handle, projectId)
    ) as ElementRow | undefined;
  }

  /** Copies an element (with its images) into a project. Returns the copy. */
  copyElement(elementId: string, toProjectId: string): Element {
    const src = this.db.prepare("SELECT * FROM elements WHERE id = ?").get(elementId) as ElementRow | undefined;
    if (!src) throw new Error(`Element not found: ${elementId}`);
    if (this.elementRow(src.handle, toProjectId)) throw new Error(`@${src.handle} already exists in the project.`);
    const id = randomUUID();
    const ts = now();
    this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO elements (id, project_id, handle, name, kind, description, voice_id, rules_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(id, toProjectId, src.handle, src.name, src.kind, src.description, src.voice_id, src.rules_json, ts, ts);
      for (const img of this.db.prepare("SELECT * FROM element_images WHERE element_id = ? ORDER BY position").all(elementId) as ImageRow[]) {
        this.db
          .prepare("INSERT INTO element_images (id, element_id, url, local_path, hosted_url, role, position, asset_id) VALUES (?,?,?,?,?,?,?,?)")
          .run(randomUUID(), id, img.url, img.local_path, img.hosted_url, img.role, img.position, img.asset_id);
      }
    })();
    return this.getElementById(id)!;
  }

  deleteElement(elementId: string): boolean {
    return this.db.prepare("DELETE FROM elements WHERE id = ?").run(elementId).changes > 0;
  }

  private replaceImages(elementId: string, images: NonNullable<ElementInput["images"]>): void {
    const current = this.db.prepare("SELECT * FROM element_images WHERE element_id = ?").all(elementId) as ImageRow[];
    const keepIds = new Set<string>();
    this.db.transaction(() => {
      images.forEach((img, position) => {
        const match = img.url ? current.find((c) => c.url === img.url) : undefined;
        if (match) {
          keepIds.add(match.id);
          this.db
            .prepare("UPDATE element_images SET role=?, position=? WHERE id=?")
            .run(img.role ?? match.role, position, match.id);
        } else {
          const id = randomUUID();
          keepIds.add(id);
          this.db
            .prepare("INSERT INTO element_images (id, element_id, url, local_path, role, position) VALUES (?,?,?,?,?,?)")
            .run(id, elementId, img.url ?? null, img.localPath ?? null, img.role ?? "primary", position);
        }
      });
      for (const c of current) {
        // Images that came from an asset are not part of the seed: a new import does not delete them.
        if (!keepIds.has(c.id) && !c.asset_id) this.db.prepare("DELETE FROM element_images WHERE id = ?").run(c.id);
      }
    })();
  }

  /** Element of a project (projectId) or of the library (null). */
  getElementByHandle(handle: string, projectId: string | null): Element | null {
    const row = this.elementRow(handle, projectId);
    return row ? this.hydrateElement(row) : null;
  }

  getElementById(id: string): Element | null {
    const row = this.db.prepare("SELECT * FROM elements WHERE id = ?").get(id) as ElementRow | undefined;
    return row ? this.hydrateElement(row) : null;
  }

  /** Element of the given image. */
  getElementByImage(imageId: string): Element | null {
    const row = this.db
      .prepare("SELECT e.* FROM elements e JOIN element_images i ON i.element_id = e.id WHERE i.id = ?")
      .get(imageId) as ElementRow | undefined;
    return row ? this.hydrateElement(row) : null;
  }

  /**
   * projectId: string = elements of that project; null = library; undefined = all.
   */
  listElements(filter: { projectId?: string | null; kind?: ElementKind } = {}): Element[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId === null) where.push("project_id IS NULL");
    else if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter.kind) {
      where.push("kind = ?");
      args.push(filter.kind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM elements${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY handle, project_id`)
      .all(...args) as ElementRow[];
    return rows.map((r) => this.hydrateElement(r));
  }

  /** How many element_images rows use this file (to avoid deleting shared files). */
  countImagesWithPath(localPath: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM element_images WHERE local_path = ?").get(localPath) as { n: number }).n;
  }

  setElementImageLocal(imageId: string, localPath: string): void {
    this.db.prepare("UPDATE element_images SET local_path = ? WHERE id = ?").run(localPath, imageId);
  }

  setElementImageHosted(imageId: string, hostedUrl: string): void {
    this.db.prepare("UPDATE element_images SET hosted_url = ? WHERE id = ?").run(hostedUrl, imageId);
  }

  updateElementImageRole(elementId: string, imageId: string, role: ElementImage["role"]): void {
    this.db.prepare("UPDATE element_images SET role = ? WHERE id = ? AND element_id = ?").run(role, imageId, elementId);
  }

  private hydrateElement(row: ElementRow): Element {
    const images = (
      this.db.prepare("SELECT * FROM element_images WHERE element_id = ? ORDER BY position").all(row.id) as ImageRow[]
    ).map(
      (i): ElementImage => ({
        id: i.id,
        elementId: i.element_id,
        url: i.url,
        localPath: i.local_path,
        hostedUrl: i.hosted_url,
        role: i.role,
        position: i.position,
        assetId: i.asset_id,
      }),
    );
    return {
      id: row.id,
      projectId: row.project_id ?? null,
      handle: row.handle,
      name: row.name,
      kind: row.kind,
      description: row.description,
      voiceId: row.voice_id,
      rules: parseJson<string[]>(row.rules_json, []),
      images,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ───────────────────────── Projects ─────────────────────────

  createProject(input: {
    name: string;
    brief?: string;
    aspectRatio?: string;
    styleNote?: string;
    budgetUsd?: number | null;
    sceneBudgetUsd?: number | null;
  }): Project {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO projects (id, name, brief, aspect_ratio, style_note, budget_usd, scene_budget_usd, created_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        input.name,
        input.brief ?? "",
        input.aspectRatio ?? "16:9",
        input.styleNote ?? "",
        input.budgetUsd ?? null,
        input.sceneBudgetUsd ?? null,
        now(),
      );
    return this.getProject(id)!;
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjects(): Project[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY created_at DESC").all() as ProjectRow[]).map((r) =>
      this.mapProject(r),
    );
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, "name" | "brief" | "aspectRatio" | "styleNote" | "budgetUsd" | "sceneBudgetUsd" | "geography" | "invariants" | "config">>,
  ): Project {
    const p = this.getProject(id);
    if (!p) throw new Error(`Project not found: ${id}`);
    const next = { ...p, ...patch };
    this.db
      .prepare(
        "UPDATE projects SET name=?, brief=?, aspect_ratio=?, style_note=?, budget_usd=?, scene_budget_usd=?, geography=?, invariants_json=?, config_json=? WHERE id=?",
      )
      .run(
        next.name,
        next.brief,
        next.aspectRatio,
        next.styleNote,
        next.budgetUsd,
        next.sceneBudgetUsd,
        next.geography,
        JSON.stringify(next.invariants ?? []),
        JSON.stringify(next.config ?? {}),
        id,
      );
    return this.getProject(id)!;
  }

  private mapProject(r: ProjectRow): Project {
    return {
      id: r.id,
      name: r.name,
      brief: r.brief,
      aspectRatio: r.aspect_ratio,
      styleNote: r.style_note,
      budgetUsd: r.budget_usd,
      folder: r.folder,
      geography: r.geography ?? "",
      invariants: parseJson<string[]>(r.invariants_json, []),
      sceneBudgetUsd: r.scene_budget_usd ?? null,
      config: parseJson<ProjectConfig>(r.config_json, {}),
      createdAt: r.created_at,
    };
  }

  setProjectFolder(id: string, folder: string): void {
    this.db.prepare("UPDATE projects SET folder = ? WHERE id = ?").run(folder, id);
  }

  // ───────────────────────── Scenes ─────────────────────────

  replaceScenes(projectId: string, scenes: SceneInput[]): Scene[] {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM scenes WHERE project_id = ?").run(projectId);
      scenes.forEach((s, i) => {
        this.db
          .prepare(
            `INSERT INTO scenes (id, project_id, position, title, duration_s, visual_prompt, motion_prompt, camera, voiceover, sfx,
               shot_type, action_start, action_end, continuity_json, must_not_json, transition, screen_direction, blocking_json, acting,
               use_geography, tags_json)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            randomUUID(),
            projectId,
            i + 1,
            s.title,
            s.durationS,
            s.visualPrompt,
            s.motionPrompt ?? "",
            s.camera ?? "",
            s.voiceover ?? "",
            s.sfx ?? "",
            s.shotType ?? "other",
            s.actionStart ?? "",
            s.actionEnd ?? "",
            JSON.stringify(s.continuity ?? {}),
            JSON.stringify(s.mustNot ?? []),
            s.transition ?? "cut",
            s.screenDirection ?? null,
            s.blocking ? JSON.stringify(s.blocking) : null,
            s.acting ?? "",
            s.useGeography === false ? 0 : 1,
            JSON.stringify(s.tags ?? []),
          );
      });
    })();
    return this.listScenes(projectId);
  }

  listScenes(projectId: string): Scene[] {
    const rows = this.db
      .prepare("SELECT * FROM scenes WHERE project_id = ? ORDER BY position")
      .all(projectId) as SceneRow[];
    const counts = this.db
      .prepare(
        "SELECT scene_id, stage, COUNT(*) AS n FROM generations WHERE project_id = ? AND status = 'succeeded' AND scene_id IS NOT NULL GROUP BY scene_id, stage",
      )
      .all(projectId) as { scene_id: string; stage: Stage; n: number }[];
    const has = (sceneId: string, stage: Stage) => counts.some((c) => c.scene_id === sceneId && c.stage === stage);
    return rows.map((r) => this.mapScene(r, has));
  }

  getScene(id: string): Scene | null {
    const row = this.db.prepare("SELECT * FROM scenes WHERE id = ?").get(id) as SceneRow | undefined;
    if (!row) return null;
    return this.listScenes(row.project_id).find((s) => s.id === id) ?? null;
  }

  updateScene(id: string, patch: Partial<SceneInput>): Scene {
    const row = this.db.prepare("SELECT * FROM scenes WHERE id = ?").get(id) as SceneRow | undefined;
    if (!row) throw new Error(`Scene not found: ${id}`);
    this.db
      .prepare(
        `UPDATE scenes SET title=?, duration_s=?, visual_prompt=?, motion_prompt=?, camera=?, voiceover=?, sfx=?,
           shot_type=?, action_start=?, action_end=?, continuity_json=?, must_not_json=?, transition=?, screen_direction=?,
           blocking_json=?, acting=?, use_geography=?, tags_json=? WHERE id=?`,
      )
      .run(
        patch.title ?? row.title,
        patch.durationS ?? row.duration_s,
        patch.visualPrompt ?? row.visual_prompt,
        patch.motionPrompt ?? row.motion_prompt,
        patch.camera ?? row.camera,
        patch.voiceover ?? row.voiceover,
        patch.sfx ?? row.sfx,
        patch.shotType ?? row.shot_type,
        patch.actionStart ?? row.action_start,
        patch.actionEnd ?? row.action_end,
        patch.continuity !== undefined ? JSON.stringify(patch.continuity) : row.continuity_json,
        patch.mustNot !== undefined ? JSON.stringify(patch.mustNot) : row.must_not_json,
        patch.transition ?? row.transition,
        patch.screenDirection !== undefined ? patch.screenDirection : row.screen_direction,
        patch.blocking !== undefined ? (patch.blocking ? JSON.stringify(patch.blocking) : null) : row.blocking_json,
        patch.acting ?? row.acting,
        patch.useGeography !== undefined ? (patch.useGeography ? 1 : 0) : row.use_geography,
        patch.tags !== undefined ? JSON.stringify(patch.tags) : row.tags_json,
        id,
      );
    return this.getScene(id)!;
  }

  setApproved(sceneId: string, stage: Stage, assetId: string | null): void {
    const col = APPROVAL_COLUMN[stage];
    this.db.prepare(`UPDATE scenes SET ${col} = ? WHERE id = ?`).run(assetId, sceneId);
  }

  /** Removes an asset from every scene approval (before deleting it). */
  clearApprovals(assetId: string): void {
    for (const col of Object.values(APPROVAL_COLUMN)) {
      this.db.prepare(`UPDATE scenes SET ${col} = NULL WHERE ${col} = ?`).run(assetId);
    }
  }

  private mapScene(r: SceneRow, has: (sceneId: string, stage: Stage) => boolean): Scene {
    let status: SceneStatus = "planned";
    if (r.approved_clip_id) status = "clip_approved";
    else if (has(r.id, "clip")) status = "clip_generated";
    else if (r.approved_keyframe_id) status = "keyframe_approved";
    else if (has(r.id, "keyframe")) status = "keyframe_generated";
    return {
      id: r.id,
      projectId: r.project_id,
      position: r.position,
      title: r.title,
      durationS: r.duration_s,
      visualPrompt: r.visual_prompt,
      motionPrompt: r.motion_prompt,
      camera: r.camera,
      voiceover: r.voiceover,
      sfx: r.sfx,
      approvedKeyframeId: r.approved_keyframe_id,
      approvedClipId: r.approved_clip_id,
      approvedVoiceoverId: r.approved_voiceover_id,
      approvedSfxId: r.approved_sfx_id,
      shotType: r.shot_type ?? "other",
      actionStart: r.action_start ?? "",
      actionEnd: r.action_end ?? "",
      continuity: parseJson<ContinuityState>(r.continuity_json, {}),
      mustNot: parseJson<string[]>(r.must_not_json, []),
      transition: r.transition ?? "cut",
      screenDirection: r.screen_direction ?? null,
      blocking: parseJson<Blocking | null>(r.blocking_json, null),
      acting: r.acting ?? "",
      useGeography: r.use_geography !== 0,
      tags: parseJson<string[]>(r.tags_json, []),
      status,
    };
  }

  // ───────────────────────── Generations ─────────────────────────

  insertGeneration(input: {
    projectId: string;
    sceneId: string | null;
    kind: GenerationKind;
    stage: Stage;
    provider: string;
    modelId: string;
    prompt: string;
    params: Record<string, unknown>;
    requestId: string | null;
    costUsd: number;
  }): Generation {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO generations (id, project_id, scene_id, kind, stage, provider, model_id, prompt, params_json, status, request_id, cost_usd, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,'running',?,?,?)`,
      )
      .run(
        id,
        input.projectId,
        input.sceneId,
        input.kind,
        input.stage,
        input.provider,
        input.modelId,
        input.prompt,
        JSON.stringify(input.params),
        input.requestId,
        input.costUsd,
        now(),
      );
    return this.getGeneration(id)!;
  }

  getGeneration(id: string): Generation | null {
    const row = this.db.prepare(`${GENERATION_SELECT} WHERE g.id = ?`).get(id) as GenerationRow | undefined;
    return row ? this.mapGeneration(row) : null;
  }

  updateGeneration(
    id: string,
    patch: Partial<Pick<Generation, "status" | "outputUrl" | "outputPath" | "hostedUrl" | "error" | "costUsd" | "requestId">> & {
      finished?: boolean;
    },
  ): Generation {
    const g = this.getGeneration(id);
    if (!g) throw new Error(`Generation not found: ${id}`);
    const next = { ...g, ...patch };
    this.db
      .prepare(
        `UPDATE generations SET status=?, output_url=?, output_path=?, hosted_url=?, error=?, cost_usd=?, request_id=?, finished_at=? WHERE id=?`,
      )
      .run(
        next.status,
        next.outputUrl,
        next.outputPath,
        next.hostedUrl,
        next.error,
        next.costUsd,
        next.requestId,
        patch.finished ? now() : g.finishedAt,
        id,
      );
    return this.getGeneration(id)!;
  }

  listGenerations(filter: GenerationFilter = {}): Generation[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) (where.push("g.project_id = ?"), args.push(filter.projectId));
    if (filter.sceneId) (where.push("g.scene_id = ?"), args.push(filter.sceneId));
    if (filter.status) (where.push("g.status = ?"), args.push(filter.status));
    if (filter.stage) (where.push("g.stage = ?"), args.push(filter.stage));
    if (filter.ids?.length) (where.push(`g.id IN (${filter.ids.map(() => "?").join(",")})`), args.push(...filter.ids));
    const sql = `${GENERATION_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY g.created_at DESC`;
    return (this.db.prepare(sql).all(...args) as GenerationRow[]).map((r) => this.mapGeneration(r));
  }

  /** Project spending: successful or running generations plus the quality checks. Failed ones do not count. */
  spentUsd(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(cost_usd), 0) FROM generations WHERE project_id = ? AND status != 'failed') +
           (SELECT COALESCE(SUM(cost_usd), 0) FROM reviews WHERE project_id = ? AND status != 'failed') AS total`,
      )
      .get(projectId, projectId) as { total: number };
    return Math.round(row.total * 10000) / 10000;
  }

  /** Spending of a scene: successful or running generations and quality checks. */
  sceneSpentUsd(sceneId: string): number {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(cost_usd), 0) FROM generations WHERE scene_id = ? AND status != 'failed') +
           (SELECT COALESCE(SUM(cost_usd), 0) FROM reviews WHERE scene_id = ? AND status != 'failed') AS total`,
      )
      .get(sceneId, sceneId) as { total: number };
    return Math.round(row.total * 10000) / 10000;
  }

  /** Waivers recorded in the project (approvals against the judges' opinion). */
  countOverrides(projectId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE project_id = ? AND judge_id = 'override'").get(projectId) as { n: number }).n;
  }

  // ───────────────────────── Quality checks ─────────────────────────

  insertReview(input: {
    projectId: string;
    sceneId: string | null;
    assetId: string;
    relatedAssetId?: string | null;
    batchId: string;
    target: ReviewTarget;
    judgeId: string;
    endpoint?: string | null;
    requestId?: string | null;
    prompt?: string;
    status: Review["status"];
    verdict?: Verdict | null;
    issues?: ReviewIssue[];
    raw?: string | null;
    costUsd?: number;
    error?: string | null;
  }): Review {
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO reviews (id, project_id, scene_id, asset_id, related_asset_id, batch_id, target, judge_id, endpoint, request_id,
           prompt, status, verdict, issues_json, raw, cost_usd, error, created_at, finished_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.projectId,
        input.sceneId,
        input.assetId,
        input.relatedAssetId ?? null,
        input.batchId,
        input.target,
        input.judgeId,
        input.endpoint ?? null,
        input.requestId ?? null,
        input.prompt ?? "",
        input.status,
        input.verdict ?? null,
        JSON.stringify(input.issues ?? []),
        input.raw ?? null,
        input.costUsd ?? 0,
        input.error ?? null,
        ts,
        input.status === "running" ? null : ts,
      );
    return this.getReview(id)!;
  }

  updateReview(
    id: string,
    patch: { status?: Review["status"]; verdict?: Verdict | null; issues?: ReviewIssue[]; raw?: string | null; costUsd?: number; error?: string | null },
  ): Review {
    const r = this.getReview(id);
    if (!r) throw new Error(`Review not found: ${id}`);
    const status = patch.status ?? r.status;
    this.db
      .prepare("UPDATE reviews SET status=?, verdict=?, issues_json=?, raw=?, cost_usd=?, error=?, finished_at=? WHERE id=?")
      .run(
        status,
        patch.verdict !== undefined ? patch.verdict : r.verdict,
        JSON.stringify(patch.issues ?? r.issues),
        patch.raw !== undefined ? patch.raw : r.raw,
        patch.costUsd ?? r.costUsd,
        patch.error !== undefined ? patch.error : r.error,
        status === "running" ? null : (r.finishedAt ?? now()),
        id,
      );
    return this.getReview(id)!;
  }

  getReview(id: string): Review | null {
    const row = this.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow | undefined;
    return row ? mapReview(row) : null;
  }

  /** Checks in reverse chronological order (the most recent first). */
  listReviews(filter: ReviewFilter = {}): Review[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) (where.push("project_id = ?"), args.push(filter.projectId));
    if (filter.assetId) (where.push("asset_id = ?"), args.push(filter.assetId));
    if (filter.batchId) (where.push("batch_id = ?"), args.push(filter.batchId));
    if (filter.status) (where.push("status = ?"), args.push(filter.status));
    if (filter.ids?.length) (where.push(`id IN (${filter.ids.map(() => "?").join(",")})`), args.push(...filter.ids));
    const sql = `SELECT * FROM reviews${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`;
    return (this.db.prepare(sql).all(...args) as ReviewRow[]).map(mapReview);
  }

  // ───────────────────────── Assets ─────────────────────────

  insertAsset(input: AssetInsert): Asset {
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO assets (id, project_id, kind, name, description, tags_json, source, generation_id, parent_asset_id, mime, local_path, url, hosted_url, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.projectId,
        input.kind,
        input.name,
        input.description ?? "",
        JSON.stringify(normalizeTags(input.tags ?? [])),
        input.source,
        input.generationId ?? null,
        input.parentAssetId ?? null,
        input.mime ?? null,
        input.localPath ?? null,
        input.url ?? null,
        input.hostedUrl ?? null,
        ts,
        ts,
      );
    return this.getAsset(id)!;
  }

  getAsset(id: string): Asset | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as AssetRow | undefined;
    return row ? this.mapAsset(row) : null;
  }

  getAssetByGeneration(generationId: string): Asset | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE generation_id = ?").get(generationId) as AssetRow | undefined;
    return row ? this.mapAsset(row) : null;
  }

  listAssets(filter: AssetFilter = {}): Asset[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) (where.push("project_id = ?"), args.push(filter.projectId));
    if (filter.kind) (where.push("kind = ?"), args.push(filter.kind));
    if (filter.source) (where.push("source = ?"), args.push(filter.source));
    if (filter.ids?.length) (where.push(`id IN (${filter.ids.map(() => "?").join(",")})`), args.push(...filter.ids));
    const sql = `SELECT * FROM assets ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, rowid DESC`;
    let assets = (this.db.prepare(sql).all(...args) as AssetRow[]).map((r) => this.mapAsset(r));
    if (filter.tag) {
      const tag = filter.tag.trim().toLowerCase();
      assets = assets.filter((a) => a.tags.includes(tag));
    }
    if (filter.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      assets = assets.filter((a) => `${a.name} ${a.description} ${a.tags.join(" ")}`.toLowerCase().includes(q));
    }
    return assets;
  }

  updateAsset(
    id: string,
    patch: Partial<Pick<Asset, "name" | "description" | "tags" | "mime" | "localPath" | "url" | "hostedUrl" | "parentAssetId">>,
  ): Asset {
    const a = this.getAsset(id);
    if (!a) throw new Error(`Asset not found: ${id}`);
    const next = { ...a, ...patch };
    this.db
      .prepare(
        "UPDATE assets SET name=?, description=?, tags_json=?, mime=?, local_path=?, url=?, hosted_url=?, parent_asset_id=?, updated_at=? WHERE id=?",
      )
      .run(
        next.name,
        next.description,
        JSON.stringify(normalizeTags(next.tags)),
        next.mime,
        next.localPath,
        next.url,
        next.hostedUrl,
        next.parentAssetId,
        now(),
        id,
      );
    return this.getAsset(id)!;
  }

  deleteAsset(id: string): void {
    this.db.prepare("DELETE FROM assets WHERE id = ?").run(id);
  }

  /** Adds an image to an element (also derived from an asset). */
  /** Removes a reference image from an element. */
  deleteElementImage(imageId: string): boolean {
    return this.db.prepare("DELETE FROM element_images WHERE id = ?").run(imageId).changes > 0;
  }

  addElementImage(
    elementId: string,
    img: { url?: string | null; localPath?: string | null; hostedUrl?: string | null; role: ElementImage["role"]; assetId?: string | null },
  ): void {
    const next = this.db
      .prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM element_images WHERE element_id = ?")
      .get(elementId) as { p: number };
    this.db
      .prepare("INSERT INTO element_images (id, element_id, url, local_path, hosted_url, role, position, asset_id) VALUES (?,?,?,?,?,?,?,?)")
      .run(randomUUID(), elementId, img.url ?? null, img.localPath ?? null, img.hostedUrl ?? null, img.role, next.p, img.assetId ?? null);
  }

  private mapAsset(r: AssetRow): Asset {
    return {
      id: r.id,
      projectId: r.project_id,
      kind: r.kind,
      name: r.name,
      description: r.description,
      tags: JSON.parse(r.tags_json) as string[],
      source: r.source,
      generationId: r.generation_id,
      parentAssetId: r.parent_asset_id,
      mime: r.mime,
      localPath: r.local_path,
      url: r.url,
      hostedUrl: r.hosted_url,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private mapGeneration(r: GenerationRow): Generation {
    return {
      id: r.id,
      assetId: r.asset_id,
      projectId: r.project_id,
      sceneId: r.scene_id,
      kind: r.kind,
      stage: r.stage,
      provider: r.provider,
      modelId: r.model_id,
      prompt: r.prompt,
      params: JSON.parse(r.params_json) as Record<string, unknown>,
      status: r.status,
      requestId: r.request_id,
      outputUrl: r.output_url,
      outputPath: r.output_path,
      hostedUrl: r.hosted_url,
      costUsd: r.cost_usd,
      error: r.error,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    };
  }
}

export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function mapReview(r: ReviewRow): Review {
  return {
    id: r.id,
    projectId: r.project_id,
    sceneId: r.scene_id,
    assetId: r.asset_id ?? "",
    relatedAssetId: r.related_asset_id,
    batchId: r.batch_id,
    target: r.target,
    judgeId: r.judge_id,
    endpoint: r.endpoint,
    requestId: r.request_id,
    prompt: r.prompt,
    status: r.status,
    verdict: r.verdict,
    issues: parseJson<ReviewIssue[]>(r.issues_json, []),
    raw: r.raw,
    costUsd: r.cost_usd,
    error: r.error,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}
