import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import { StudioError } from "./errors.js";
import type { GenerationKind } from "./domain/types.js";

/**
 * Registro dei modelli: ogni modello è dichiarato in config/models.json con la
 * mappatura tra la richiesta generica (GenerationRequest) e i campi dell'endpoint.
 * Cambiare provider o modello = modificare un file JSON, non il codice.
 */

const DurationSchema = z.object({
  field: z.string(),
  /** Alcuni endpoint vogliono la durata come stringa ("5"). */
  asString: z.boolean().default(false),
  /** Valori ammessi (se l'endpoint accetta solo alcuni valori). */
  allowed: z.array(z.number()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

const ModelSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  provider: z.enum(["fal", "mock"]),
  kind: z.enum(["image", "video", "speech", "sfx", "music"]),
  endpoint: z.string(),
  input: z.object({
    prompt: z.string().optional(),
    text: z.string().optional(),
    referenceImages: z.object({ field: z.string(), mode: z.enum(["array", "single"]) }).optional(),
    referenceVideos: z.object({ field: z.string(), mode: z.enum(["array", "single"]) }).optional(),
    referenceAudio: z.object({ field: z.string(), mode: z.enum(["array", "single"]) }).optional(),
    startImage: z.string().optional(),
    endImage: z.string().optional(),
    duration: DurationSchema.optional(),
    aspectRatio: z.string().optional(),
    resolution: z.string().optional(),
    generateAudio: z.string().optional(),
    draft: z.string().optional(),
    task: z.string().optional(),
    voice: z.string().optional(),
    seed: z.string().optional(),
    /**
     * Soggetti con immagini proprie dentro la clip (es. Kling: elements con frontal_image_url e
     * reference_image_urls, citati nel prompt come @Element1). Le menzioni @handle vengono riscritte.
     */
    elements: z
      .object({
        field: z.string(),
        frontal: z.string(),
        references: z.string(),
        maxElements: z.number().int().positive().default(4),
        maxReferences: z.number().int().positive().default(3),
        /** Come citare il soggetto n-esimo nel prompt; {n} parte da 1. */
        mention: z.string().default("@Element{n}"),
      })
      .optional(),
    fixed: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({ urlPath: z.string() }),
  maxReferenceImages: z.number().int().positive().optional(),
  /**
   * Come il prompt cita l'immagine di riferimento n-esima: Seedance vuole "@Image{n}", HappyWan
   * "Image {n}" (vedi la descrizione del campo prompt sulla pagina del modello).
   */
  referenceLabel: z.string().default("@Image{n}"),
  /** Lunghezza massima del prompt accettata dall'endpoint: oltre, le sezioni meno importanti vengono tolte. */
  maxPromptChars: z.number().int().positive().optional(),
  pricing: z.object({
    unit: z.enum(["image", "second", "char", "call"]),
    usd: z.number().nonnegative(),
    /** false = prezzo e campi da confermare sulla pagina del modello (vedi `npm run verify-models`). */
    verified: z.boolean(),
    note: z.string().optional(),
  }),
});

/** Modello che giudica un'immagine o un video e risponde con un testo (meglio se con un JSON finale). */
const JudgeSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  provider: z.enum(["fal", "mock"]),
  media: z.enum(["image", "video"]),
  endpoint: z.string(),
  input: z.object({
    media: z.string(),
    mediaMode: z.enum(["array", "single"]),
    prompt: z.string(),
    /** Campo del prompt di sistema; se manca, il prompt di sistema va in testa al prompt. */
    system: z.string().optional(),
    fixed: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({
    textPath: z.string(),
    /** Percorso del costo effettivo nella risposta, se l'endpoint lo restituisce. */
    costPath: z.string().optional(),
  }),
  maxPromptChars: z.number().int().positive().optional(),
  pricing: z.object({
    unit: z.enum(["call", "second"]),
    usd: z.number().nonnegative(),
    verified: z.boolean(),
    note: z.string().optional(),
  }),
});

const ShotRouting = z.record(z.string(), z.string());

const ConfigSchema = z.object({
  defaults: z.object({
    keyframe: z.string(),
    clip: z.string(),
    clipFinal: z.string(),
    voiceover: z.string(),
    sfx: z.string(),
    voice: z.string(),
  }),
  /** Modello per tipo di inquadratura (shotType), per fase: vince sul default, perde sul modello indicato a mano. */
  routing: z
    .object({ keyframe: ShotRouting.optional(), clip: ShotRouting.optional(), clipFinal: ShotRouting.optional() })
    .default({}),
  models: z.array(ModelSchema).min(1),
  judges: z.array(JudgeSchema).default([]),
  /** Giudici usati di default per ciascun controllo. */
  qa: z
    .object({
      keyframe: z.array(z.string()).default([]),
      clip: z.array(z.string()).default([]),
      cut: z.array(z.string()).default([]),
    })
    .default({ keyframe: [], clip: [], cut: [] }),
});

export type ModelConfig = z.infer<typeof ModelSchema>;
export type JudgeConfig = z.infer<typeof JudgeSchema>;
export type ModelsConfig = z.infer<typeof ConfigSchema>;

export class ModelRegistry {
  private readonly byId = new Map<string, ModelConfig>();
  private readonly judgesById = new Map<string, JudgeConfig>();

  constructor(public readonly config: ModelsConfig) {
    for (const m of config.models) {
      if (this.byId.has(m.id)) throw new StudioError("invalid_input", `Modello duplicato nel registro: ${m.id}`);
      this.byId.set(m.id, m);
    }
    for (const [slot, id] of Object.entries(config.defaults)) {
      if (slot === "voice") continue;
      if (!this.byId.has(id)) throw new StudioError("invalid_input", `Il default "${slot}" punta a un modello inesistente: ${id}`);
    }
    for (const [stage, table] of Object.entries(config.routing)) {
      for (const [shot, id] of Object.entries(table ?? {})) {
        if (!this.byId.has(id)) throw new StudioError("invalid_input", `routing.${stage}.${shot} punta a un modello inesistente: ${id}`);
      }
    }
    for (const j of config.judges) {
      if (this.judgesById.has(j.id)) throw new StudioError("invalid_input", `Giudice duplicato nel registro: ${j.id}`);
      this.judgesById.set(j.id, j);
    }
    for (const [target, ids] of Object.entries(config.qa)) {
      for (const id of ids) {
        if (!this.judgesById.has(id)) throw new StudioError("invalid_input", `qa.${target} punta a un giudice inesistente: ${id}`);
      }
    }
  }

  judge(id: string): JudgeConfig {
    const j = this.judgesById.get(id);
    if (!j) {
      throw new StudioError("model_error", `Giudice sconosciuto: "${id}". Disponibili: ${[...this.judgesById.keys()].join(", ") || "(nessuno)"}`);
    }
    return j;
  }

  listJudges(): JudgeConfig[] {
    return [...this.judgesById.values()];
  }

  static fromFile(path: string): ModelRegistry {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new StudioError("invalid_input", `Impossibile leggere ${path}: ${(e as Error).message}`);
    }
    const parsed = ConfigSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StudioError("invalid_input", `config/models.json non valido: ${z.prettifyError(parsed.error)}`);
    }
    return new ModelRegistry(parsed.data);
  }

  get(id: string): ModelConfig {
    const m = this.byId.get(id);
    if (!m) {
      throw new StudioError("model_error", `Modello sconosciuto: "${id}". Disponibili: ${[...this.byId.keys()].join(", ")}`);
    }
    return m;
  }

  list(kind?: GenerationKind): ModelConfig[] {
    const all = [...this.byId.values()];
    return kind ? all.filter((m) => m.kind === kind) : all;
  }
}

/** Legge un valore annidato con percorso tipo "images.0.url". */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
