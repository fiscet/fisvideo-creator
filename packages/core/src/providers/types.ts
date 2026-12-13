import type { ModelConfig } from "../models.js";

/** Richiesta generica, indipendente dal provider. */
export interface GenerationRequest {
  prompt?: string;
  /** Testo da leggere (voce) o descrizione dell'effetto sonoro. */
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
  /** Soggetti con immagini proprie (modelli con input.elements). */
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
 * Contratto di ogni provider (fal, WaveSpeed, API ufficiali...).
 * Il flusso è sempre: submit → poll finché "done" → scarica. Così le generazioni
 * lunghe sopravvivono al riavvio del processo e nessuna chiamata resta bloccata.
 */
export interface MediaProvider {
  readonly name: string;
  submit(model: ModelConfig, req: GenerationRequest): Promise<{ requestId: string }>;
  poll(model: ModelConfig, requestId: string): Promise<PollResult>;
  /** Carica un file locale e restituisce un URL utilizzabile come riferimento. */
  upload(filePath: string): Promise<string>;
  /** Chiamata generica a un endpoint (usata dai giudici): stesso flusso submit → poll. */
  submitRaw(endpoint: string, input: Record<string, unknown>): Promise<{ requestId: string }>;
  pollRaw(endpoint: string, requestId: string): Promise<RawPollResult>;
}

/** Durata effettiva accettata dal modello (arrotondata ai valori ammessi). */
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

/** Costruisce il corpo della richiesta secondo la mappatura dichiarata nel modello. */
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
      // Alcuni endpoint vogliono almeno un'immagine di riferimento: se manca, si ripete la frontale.
      return { [e.frontal]: el.frontalImageUrl, [e.references]: refs.length ? refs : [el.frontalImageUrl] };
    });
  }
  return input;
}

/** Stima del costo in USD, secondo il prezzo dichiarato nel registro. */
export function estimateCost(model: ModelConfig, req: GenerationRequest): number {
  const { unit, usd } = model.pricing;
  let units = 1;
  if (unit === "image") units = req.numImages ?? 1;
  else if (unit === "second") units = resolveDuration(model, req.durationS) ?? 1;
  else if (unit === "char") units = (req.text ?? req.prompt ?? "").length;
  return Math.round(units * usd * 10000) / 10000;
}
