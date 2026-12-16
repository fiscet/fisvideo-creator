import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import { StudioError } from "./errors.js";
import type { GenerationKind } from "./domain/types.js";

/**
 * Model registry: every model is declared in config/models.json with the mapping
 * between the generic request (GenerationRequest) and the endpoint fields.
 * Changing provider or model = editing a JSON file, not the code.
 */

const DurationSchema = z.object({
  field: z.string(),
  /** Some endpoints want the duration as a string ("5"). */
  asString: z.boolean().default(false),
  /** Allowed values (if the endpoint accepts only some values). */
  allowed: z.array(z.number()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

const ModelSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  provider: z.enum(["cheaperinference", "fal", "mock"]),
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
     * Subjects with their own images inside the clip (e.g. Kling: elements with frontal_image_url and
     * reference_image_urls, mentioned in the prompt as @Element1). The @handle mentions are rewritten.
     */
    elements: z
      .object({
        field: z.string(),
        frontal: z.string(),
        references: z.string(),
        maxElements: z.number().int().positive().default(4),
        maxReferences: z.number().int().positive().default(3),
        /** How to mention the n-th subject in the prompt; {n} starts at 1. */
        mention: z.string().default("@Element{n}"),
      })
      .optional(),
    fixed: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({ urlPath: z.string() }),
  maxReferenceImages: z.number().int().positive().optional(),
  /**
   * How the prompt mentions the n-th reference image: Seedance wants "@Image{n}", HappyWan
   * "Image {n}" (see the description of the prompt field on the model page).
   */
  referenceLabel: z.string().default("@Image{n}"),
  /** Maximum prompt length accepted by the endpoint: beyond it, the least important sections are dropped. */
  maxPromptChars: z.number().int().positive().optional(),
  pricing: z.object({
    unit: z.enum(["image", "second", "char", "call"]),
    usd: z.number().nonnegative(),
    /** false = price and fields to confirm on the model page (see `npm run verify-models`). */
    verified: z.boolean(),
    note: z.string().optional(),
  }),
});

/** Model that judges an image or a video and answers with text (ideally ending with a JSON). */
const JudgeSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  provider: z.enum(["cheaperinference", "fal", "mock"]),
  media: z.enum(["image", "video"]),
  endpoint: z.string(),
  input: z.object({
    media: z.string(),
    mediaMode: z.enum(["array", "single"]),
    prompt: z.string(),
    /** System prompt field; if missing, the system prompt goes at the top of the prompt. */
    system: z.string().optional(),
    fixed: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.object({
    textPath: z.string(),
    /** Path of the actual cost in the response, if the endpoint returns it. */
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
  /** Model per shot type (shotType), per stage: wins over the default, loses to a model given by hand. */
  routing: z
    .object({ keyframe: ShotRouting.optional(), clip: ShotRouting.optional(), clipFinal: ShotRouting.optional() })
    .default({}),
  models: z.array(ModelSchema).min(1),
  judges: z.array(JudgeSchema).default([]),
  /** Judges used by default for each check. */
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
      if (this.byId.has(m.id)) throw new StudioError("invalid_input", `Duplicate model in the registry: ${m.id}`);
      this.byId.set(m.id, m);
    }
    for (const [slot, id] of Object.entries(config.defaults)) {
      if (slot === "voice") continue;
      if (!this.byId.has(id)) throw new StudioError("invalid_input", `The default "${slot}" points to a model that does not exist: ${id}`);
    }
    for (const [stage, table] of Object.entries(config.routing)) {
      for (const [shot, id] of Object.entries(table ?? {})) {
        if (!this.byId.has(id)) throw new StudioError("invalid_input", `routing.${stage}.${shot} points to a model that does not exist: ${id}`);
      }
    }
    for (const j of config.judges) {
      if (this.judgesById.has(j.id)) throw new StudioError("invalid_input", `Duplicate judge in the registry: ${j.id}`);
      this.judgesById.set(j.id, j);
    }
    for (const [target, ids] of Object.entries(config.qa)) {
      for (const id of ids) {
        if (!this.judgesById.has(id)) throw new StudioError("invalid_input", `qa.${target} points to a judge that does not exist: ${id}`);
      }
    }
  }

  judge(id: string): JudgeConfig {
    const j = this.judgesById.get(id);
    if (!j) {
      throw new StudioError("model_error", `Unknown judge: "${id}". Available: ${[...this.judgesById.keys()].join(", ") || "(none)"}`);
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
      throw new StudioError("invalid_input", `Cannot read ${path}: ${(e as Error).message}`);
    }
    const parsed = ConfigSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StudioError("invalid_input", `config/models.json is not valid: ${z.prettifyError(parsed.error)}`);
    }
    return new ModelRegistry(parsed.data);
  }

  get(id: string): ModelConfig {
    const m = this.byId.get(id);
    if (!m) {
      throw new StudioError("model_error", `Unknown model: "${id}". Available: ${[...this.byId.keys()].join(", ")}`);
    }
    return m;
  }

  list(kind?: GenerationKind): ModelConfig[] {
    const all = [...this.byId.values()];
    return kind ? all.filter((m) => m.kind === kind) : all;
  }
}

/** Reads a nested value with a path like "images.0.url". */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
