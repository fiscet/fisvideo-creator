/**
 * Tipi di dominio. Nessuna dipendenza da database, provider o protocollo MCP:
 * sono il contratto condiviso da qualsiasi interfaccia (MCP oggi, web domani).
 */

export type ElementKind = "character" | "prop" | "environment" | "voice" | "style";

export interface ElementImage {
  id: string;
  elementId: string;
  /** URL originale (es. CDN di Higgsfield). */
  url: string | null;
  /** Copia locale, relativa alla cartella dati. */
  localPath: string | null;
  /** URL ospitato dal provider (cache dell'upload). */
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
  /** Asset di progetto da cui deriva l'immagine, se creata da un asset. */
  assetId: string | null;
}

export interface Element {
  id: string;
  /** Progetto a cui appartiene; null = libreria, da copiare in un progetto prima dell'uso. */
  projectId: string | null;
  /** Nome per le menzioni: `@mila`, `@nuvi-grande`. */
  handle: string;
  name: string;
  kind: ElementKind;
  description: string;
  voiceId: string | null;
  /**
   * Regole fisse dell'element nel suo progetto (es. per un'auto:
   * "left-hand drive: the steering wheel is on the LEFT seat"). Entrano nei prompt e nei controlli.
   */
  rules: string[];
  images: ElementImage[];
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  brief: string;
  aspectRatio: string;
  styleNote: string;
  budgetUsd: number | null;
  /** Nome della cartella in data/progetti/. Stabile: non cambia se si rinomina il progetto. */
  folder: string | null;
  /**
   * Geografia della location, valida per tutte le scene: lato di guida, corsie, senso di marcia,
   * pendenza, curve, dove si ferma chi, punti di riferimento. Entra nei prompt e nei controlli.
   */
  geography: string;
  /**
   * Regole che valgono in ogni inquadratura e che i giudici verificano una per una
   * (es. "volante a sinistra", "auto sempre nella corsia di destra"). Una violazione boccia.
   */
  invariants: string[];
  /** Tetto di spesa per singola scena (keyframe + clip). null = nessun tetto. */
  sceneBudgetUsd: number | null;
  createdAt: string;
}

export type AssetKind = "image" | "audio" | "video";
export type AssetSource = "upload" | "generated";

/** File di un progetto (immagine, audio o video), caricato o generato. */
export interface Asset {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  description: string;
  tags: string[];
  source: AssetSource;
  /** Generazione che l'ha prodotto (solo asset generati): contiene prompt, modello e costo. */
  generationId: string | null;
  /** Asset da cui deriva (es. il keyframe di una clip). */
  parentAssetId: string | null;
  mime: string | null;
  /** Copia locale, relativa alla cartella dati. */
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
  /** Asset creato quando la generazione è riuscita. */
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

/** Tipo di inquadratura: decide il modello (routing) e le regole di regia applicate. */
export type ShotType = "product" | "character" | "vehicle" | "action" | "landscape" | "packshot" | "other";
/** Come si entra nella scena dalla precedente. `continuous` = la camera prosegue: si concatena dall'ultimo frame. */
export type Transition = "cut" | "match_cut" | "continuous" | "time_jump";
/** Direzione del movimento principale sullo schermo (regola dei 180 gradi). */
export type ScreenDirection = "left_to_right" | "right_to_left" | "toward_camera" | "away_from_camera" | "static";
/**
 * Stato di continuità: chiave → valore, es. { "auto.portiere": "chiuse", "borsa": "sul sedile del passeggero" }.
 * In ogni scena si indicano solo le chiavi che valgono o cambiano alla FINE dell'inquadratura;
 * lo stato iniziale è quello finale della scena precedente.
 */
export type ContinuityState = Record<string, string>;

/** Posizione di un personaggio o di un oggetto in coordinate di schermo (lato dello spettatore). */
export interface BlockingEntry {
  /** Element (@handle) o nome libero. */
  who: string;
  side: "left" | "center" | "right" | "gone";
  depth?: "near" | "middle" | "far";
  posture?: string;
  /** Cosa tiene in mano. */
  holds?: string;
  /** Dove guarda o verso dove è rivolto. */
  facing?: string;
}

export interface Blocking {
  /** Da dove riprende la camera (es. "dal ciglio della strada, guardando in discesa"). */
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
  /** Cosa si vede e cosa succede nel primo frame. */
  actionStart: string;
  /** Cosa si vede e come finisce l'azione nell'ultimo frame. */
  actionEnd: string;
  /** Stato a fine inquadratura (solo le chiavi che valgono o cambiano qui). */
  continuity: ContinuityState;
  /** Cose che non devono succedere in questa inquadratura. */
  mustNot: string[];
  transition: Transition;
  screenDirection: ScreenDirection | null;
  /** Posizioni in coordinate di schermo nel primo e nell'ultimo frame. */
  blocking: Blocking | null;
  /** Compito d'attore: direzione di scena, motivo, obiettivo, ostacolo, tattica (lo sguardo come azione). */
  acting: string;
  /**
   * Se la geografia e le regole fisse del progetto valgono per questa scena (false per scene in un
   * altro luogo, es. la villa in un film ambientato soprattutto sulla strada).
   */
  useGeography: boolean;
  /** Id di asset (non di generazioni). */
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
  /** Approvazioni in deroga ai giudici: se crescono, il metodo non sta funzionando. */
  overrides: number;
  spentUsd: number;
  remainingUsd: number | null;
}

// ───────────────────────── Controlli di qualità ─────────────────────────

export type ReviewTarget = "keyframe" | "clip" | "cut";
export type Verdict = "pass" | "fail" | "unknown";

export interface ReviewIssue {
  tStart: number | null;
  tEnd: number | null;
  category: string;
  severity: "high" | "medium" | "low";
  description: string;
}

/** Giudizio di un modello (o una deroga dell'utente) su un asset. */
export interface Review {
  id: string;
  projectId: string;
  sceneId: string | null;
  /** Asset giudicato (per un taglio: la clip che segue il taglio). */
  assetId: string;
  /** Per un taglio: la clip che precede. */
  relatedAssetId: string | null;
  /** Raggruppa i giudici lanciati insieme. */
  batchId: string;
  target: ReviewTarget;
  /** Id del giudice in config/models.json, oppure "override" per una deroga dell'utente. */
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
  /** Problemi di gravità alta o media dell'ultimo controllo. */
  issues: (ReviewIssue & { judgeId: string })[];
  overrideReason: string | null;
}
