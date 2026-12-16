import type { ModelConfig } from "../models.js";

/** Generic request, independent of the provider. */
export interface GenerationRequest {
  prompt?: string;
  /** Text to read aloud (voiceover) or description of the sound effect. */
  text?: string;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  startImageUrl?: string;
  endImageUrl?: string;
  durationS?: number;
  aspectRatio?: string;
  resolution?: string;
  generateAudio?: boolean;
  draft?: boolean;
  task?: string;
  voice?: string;
  seed?: number;
  numImages?: number;
  /** Subjects with their own images (models with input.elements). */
  elements?: { frontalImageUrl: string; referenceImageUrls: string[] }[];
}

export type RawPollResult =
  | { state: "running" }
  | { state: "done"; data: unknown }
  | { state: "failed"; error: string };

export type PollResult =
  | { state: "running" }
  | { state: "done"; outputUrl: string; raw?: unknown }
  | { state: "failed"; error: string };

/**
 * Contract of every provider (CheaperInference, fal, official APIs...).
 * The flow is always: submit → poll until "done" → download. This way long
 * generations survive a process restart and no call stays blocked.
 */
export interface MediaProvider {
  readonly name: string;
  /** true = upload() returns a self-contained URL (data URL): it is sent every time and never cached. */
  readonly inlineUploads?: boolean;
  submit(model: ModelConfig, req: GenerationRequest): Promise<{ requestId: string }>;
  poll(model: ModelConfig, requestId: string): Promise<PollResult>;
  /** Uploads a local file and returns a URL usable as a reference. */
  upload(filePath: string): Promise<string>;
  /** Generic call to an endpoint (used by the judges): same submit → poll flow. */
  submitRaw(endpoint: string, input: Record<string, unknown>): Promise<{ requestId: string }>;
  pollRaw(endpoint: string, requestId: string): Promise<RawPollResult>;
}

/** Duration actually accepted by the model (rounded to the allowed values). */
export function resolveDuration(model: ModelConfig, requested: number | undefined): number | undefined {
  const d = model.input.duration;
  if (!d || requested === undefined) return requested;
  if (d.allowed?.length) {
    const sorted = [...d.allowed].sort((a, b) => a - b);
    return sorted.find((v) => v >= requested) ?? sorted[sorted.length - 1];
  }
  let v = Math.ceil(requested);
  if (d.min !== undefined) v = Math.max(v, d.min);
  if (d.max !== undefined) v = Math.min(v, d.max);
  return v;
}

/** Builds the request body according to the mapping declared in the model. */
export function buildInput(model: ModelConfig, req: GenerationRequest): Record<string, unknown> {
  const m = model.input;
  const input: Record<string, unknown> = { ...m.fixed };
  if (m.prompt && req.prompt !== undefined) input[m.prompt] = req.prompt;
  if (m.text && req.text !== undefined) input[m.text] = req.text;
  if (m.referenceImages && req.referenceImageUrls?.length) {
    const urls = model.maxReferenceImages
      ? req.referenceImageUrls.slice(0, model.maxReferenceImages)
      : req.referenceImageUrls;
    input[m.referenceImages.field] = m.referenceImages.mode === "array" ? urls : urls[0];
  }
  if (m.referenceVideos && req.referenceVideoUrls?.length) {
    const urls = req.referenceVideoUrls;
    input[m.referenceVideos.field] = m.referenceVideos.mode === "array" ? urls : urls[0];
  }
  if (m.referenceAudio && req.referenceAudioUrls?.length) {
    const urls = req.referenceAudioUrls;
    input[m.referenceAudio.field] = m.referenceAudio.mode === "array" ? urls : urls[0];
  }
  if (m.startImage && req.startImageUrl) input[m.startImage] = req.startImageUrl;
  if (m.endImage && req.endImageUrl) input[m.endImage] = req.endImageUrl;
  if (m.duration) {
    const eff = resolveDuration(model, req.durationS);
    if (eff !== undefined) input[m.duration.field] = m.duration.asString ? String(eff) : eff;
  }
  if (m.aspectRatio && req.aspectRatio) input[m.aspectRatio] = req.aspectRatio;
  if (m.resolution && req.resolution) input[m.resolution] = req.resolution;
  if (m.generateAudio && req.generateAudio !== undefined) input[m.generateAudio] = req.generateAudio;
  if (m.draft && req.draft !== undefined) input[m.draft] = req.draft;
  if (m.task && req.task) input[m.task] = req.task;
  if (m.voice && req.voice) input[m.voice] = req.voice;
  if (m.seed && req.seed !== undefined) input[m.seed] = req.seed;
  if (m.elements && req.elements?.length) {
    const e = m.elements;
    input[e.field] = req.elements.slice(0, e.maxElements).map((el) => {
      const refs = el.referenceImageUrls.slice(0, e.maxReferences);
      // Some endpoints want at least one reference image: if there is none, the frontal one is repeated.
      return { [e.frontal]: el.frontalImageUrl, [e.references]: refs.length ? refs : [el.frontalImageUrl] };
    });
  }
  return input;
}

/** Cost estimate in USD, according to the price declared in the registry. */
export function estimateCost(model: ModelConfig, req: GenerationRequest): number {
  const { unit, usd } = model.pricing;
  let units = 1;
  if (unit === "image") units = req.numImages ?? 1;
  else if (unit === "second") units = resolveDuration(model, req.durationS) ?? 1;
  else if (unit === "char") units = (req.text ?? req.prompt ?? "").length;
  return Math.round(units * usd * 10000) / 10000;
}
