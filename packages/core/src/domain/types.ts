/**
  * Domain types. No dependency on the database, providers or the MCP protocol:
  * they are the contract shared by any interface (MCP today, web tomorrow).
 */

export type ElementKind = "character" | "prop" | "environment" | "voice" | "style";

export interface ElementImage {
  id: string;
  elementId: string;
  /** Original URL (e.g. Higgsfield CDN). */
  url: string | null;
  /** Local copy, relative to the data folder. */
  localPath: string | null;
  /** URL hosted by the provider (upload cache). */
  hostedUrl: string | null;
  role:
    | "primary"
    | "sheet"
    | "extra"
    | "front"
    | "rear"
    | "side"
    | "side_right"
    | "three_quarter_front"
    | "three_quarter_rear"
    | "top"
    | "interior"
    | "detail"
    | "wide";
  position: number;
  /** Project asset the image derives from, if it was created from an asset. */
  assetId: string | null;
}

export interface Element {
  id: string;
  /** Project it belongs to; null = library, to be copied into a project before use. */
  projectId: string | null;
  /** Name used in mentions: `@mila`, `@nuvi-grande`. */
  handle: string;
  name: string;
  kind: ElementKind;
  description: string;
  voiceId: string | null;
  /**
    * Fixed rules of the element in its project (e.g. for a car:
   * "left-hand drive: the steering wheel is on the LEFT seat"). They go into the prompts and the checks.
   */
  rules: string[];
  images: ElementImage[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Structured project settings that the code reads (the third source next to the columns of `projects`:
 * aspect ratio and budgets stay in their columns, nothing here repeats them). Validated in project-config.ts.
 */
export interface ProjectConfig {
  /** 2 = the project uses the three documents and the prompt compiler rules (bible.md, scenes.md, generation-rules.md). Absent = legacy. */
  docsVersion?: 2;
  /** Model id used for keyframes when the call names none (before routing and global defaults). */
  defaultImageModel?: string;
  /** Model id used for clips when the call names no model and no quality. */
  defaultVideoModel?: string;
  /** E.g. "480p": sent to models that declare a resolution field; informational for the others. */
  defaultResolution?: string;
  /** Soft limit of the clip prompt for this project (default: CLIP_PROMPT_MAX). */
  clipPromptMaxChars?: number;
}

export interface Project {
  id: string;
  name: string;
  brief: string;
  aspectRatio: string;
  styleNote: string;
  budgetUsd: number | null;
  /** Name of the folder in data/projects/. Stable: it does not change if the project is renamed. */
  folder: string | null;
  /**
    * Geography of the location, valid for all scenes: driving side, lanes, direction of travel,
    * slope, bends, where things stop, landmarks. Goes into the prompts and the checks.
   */
  geography: string;
  /**
    * Rules that hold in every shot and that the judges check one by one
    * (e.g. "steering wheel on the left", "car always in the right-hand lane"). A violation fails the shot.
   */
  invariants: string[];
  /** Spending cap per single scene (keyframe + clip). null = no cap. */
  sceneBudgetUsd: number | null;
  config: ProjectConfig;
  createdAt: string;
}

export type AssetKind = "image" | "audio" | "video";
export type AssetSource = "upload" | "generated";

/** File of a project (image, audio or video), uploaded or generated. */
export interface Asset {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  description: string;
  tags: string[];
  source: AssetSource;
  /** Generation that produced it (generated assets only): holds prompt, model and cost. */
  generationId: string | null;
  /** Asset it derives from (e.g. the keyframe of a clip). */
  parentAssetId: string | null;
  mime: string | null;
  /** Local copy, relative to the data folder. */
  localPath: string | null;
  url: string | null;
  hostedUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export type GenerationKind = "image" | "video" | "speech" | "sfx" | "music";
export type GenerationStatus = "running" | "succeeded" | "failed";
export type Stage = "keyframe" | "clip" | "voiceover" | "sfx";

export interface Generation {
  id: string;
  /** Asset created when the generation succeeded. */
  assetId: string | null;
  projectId: string;
  sceneId: string | null;
  kind: GenerationKind;
  stage: Stage;
  provider: string;
  modelId: string;
  prompt: string;
  params: Record<string, unknown>;
  status: GenerationStatus;
  requestId: string | null;
  outputUrl: string | null;
  outputPath: string | null;
  hostedUrl: string | null;
  costUsd: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** Shot type: decides the model (routing) and the direction rules applied. */
export type ShotType = "product" | "character" | "vehicle" | "action" | "landscape" | "packshot" | "other";
/** How the scene is entered from the previous one. `continuous` = the camera keeps going: chain from the last frame. */
export type Transition = "cut" | "match_cut" | "continuous" | "time_jump";
/** Direction of the main movement on screen (180-degree rule). */
export type ScreenDirection = "left_to_right" | "right_to_left" | "toward_camera" | "away_from_camera" | "static";
/**
  * Continuity state: key → value, e.g. { "car.doors": "closed", "bag": "on the passenger seat" }.
  * Each scene lists only the keys that hold or change at the END of the shot;
  * the starting state is the final state of the previous scene.
 */
export type ContinuityState = Record<string, string>;

/** Position of a character or an object in screen coordinates (viewer's side). */
export interface BlockingEntry {
  /** Element (@handle) o nome libero. */
  who: string;
  side: "left" | "center" | "right" | "gone";
  depth?: "near" | "middle" | "far";
  posture?: string;
  /** Cosa tiene in mano. */
  holds?: string;
  /** Where they look or which way they face. */
  facing?: string;
}

export interface Blocking {
  /** Where the camera shoots from (e.g. "from the roadside, looking downhill"). */
  camera?: string;
  start: BlockingEntry[];
  end: BlockingEntry[];
}

export type SceneStatus =
  | "planned"
  | "keyframe_generated"
  | "keyframe_approved"
  | "clip_generated"
  | "clip_approved";

export interface Scene {
  id: string;
  projectId: string;
  position: number;
  title: string;
  durationS: number;
  visualPrompt: string;
  motionPrompt: string;
  camera: string;
  voiceover: string;
  sfx: string;
  shotType: ShotType;
  /** What is seen and what happens in the first frame. */
  actionStart: string;
  /** What is seen and how the action ends in the last frame. */
  actionEnd: string;
  /** State at the end of the shot (only the keys that hold or change here). */
  continuity: ContinuityState;
  /** Things that must not happen in this shot. */
  mustNot: string[];
  transition: Transition;
  screenDirection: ScreenDirection | null;
  /** Positions in screen coordinates in the first and last frame. */
  blocking: Blocking | null;
  /** Acting task: stage direction, motive, goal, obstacle, tactic (the gaze as an action). */
  acting: string;
  /**
    * Whether the project's geography and fixed rules apply to this scene (false for scenes in another
    * place, e.g. the villa in a film set mostly on the road).
   */
  useGeography: boolean;
  /**
   * Location scopes of the scene (e.g. ["road"], ["villa"]): the rules tagged with a scope apply only to
   * scenes that carry it. Without tags a scene follows `useGeography` (legacy behaviour).
   */
  tags: string[];
  /** Asset ids (not generation ids). */
  approvedKeyframeId: string | null;
  approvedClipId: string | null;
  approvedVoiceoverId: string | null;
  approvedSfxId: string | null;
  status: SceneStatus;
}

export interface ProjectSummary {
  project: Project;
  assetCounts: Record<AssetKind, number>;
  scenes: Scene[];
  totalDurationS: number;
  /** Approvals that override the judges: if they grow, the method is not working. */
  overrides: number;
  spentUsd: number;
  remainingUsd: number | null;
}

// ───────────────────────── Quality checks ─────────────────────────

export type ReviewTarget = "keyframe" | "clip" | "cut";
export type Verdict = "pass" | "fail" | "unknown";

export interface ReviewIssue {
  tStart: number | null;
  tEnd: number | null;
  category: string;
  severity: "high" | "medium" | "low";
  description: string;
}

/** A model's verdict (or a user's waiver) on an asset. */
export interface Review {
  id: string;
  projectId: string;
  sceneId: string | null;
  /** Judged asset (for a cut: the clip that follows the cut). */
  assetId: string;
  /** For a cut: the clip that precedes. */
  relatedAssetId: string | null;
  /** Groups the judges launched together. */
  batchId: string;
  target: ReviewTarget;
  /** Judge id in config/models.json, or "override" for a user's waiver. */
  judgeId: string;
  endpoint: string | null;
  requestId: string | null;
  prompt: string;
  status: "running" | "done" | "failed";
  verdict: Verdict | null;
  issues: ReviewIssue[];
  raw: string | null;
  costUsd: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export type QaVerdict = Verdict | "pending" | "none" | "overridden";

export interface QaStatus {
  assetId: string;
  verdict: QaVerdict;
  batchId: string | null;
  /** High or medium severity problems of the latest check. */
  issues: (ReviewIssue & { judgeId: string })[];
  overrideReason: string | null;
}
