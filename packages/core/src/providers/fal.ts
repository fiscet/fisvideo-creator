import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { fal } from "@fal-ai/client";
import { StudioError } from "../errors.js";
import { getPath, type ModelConfig } from "../models.js";
import { buildInput, type GenerationRequest, type MediaProvider, type PollResult, type RawPollResult } from "./types.js";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/** Messaggio d'errore con stato HTTP e corpo della risposta di fal, quando ci sono. */
function describe(e: unknown): string {
  const err = e as { message?: string; status?: number; body?: unknown };
  const parts = [err.message ?? String(e)];
  if (err.status) parts.push(`HTTP ${err.status}`);
  if (err.body !== undefined) {
    const body = typeof err.body === "string" ? err.body : JSON.stringify(err.body);
    parts.push(body.slice(0, 600));
  }
  return parts.join(" · ");
}

export class FalProvider implements MediaProvider {
  readonly name = "fal";
  private configured = false;

  constructor(private readonly apiKey: string | undefined = process.env.FAL_KEY) {}

  private ensureConfigured(): void {
    if (this.configured) return;
    if (!this.apiKey) {
      throw new StudioError(
        "missing_api_key",
        "FAL_KEY non impostata. Copia .env.example in .env nella cartella del progetto e inserisci la tua chiave fal.",
      );
    }
    fal.config({ credentials: this.apiKey });
    this.configured = true;
  }

  async submit(model: ModelConfig, req: GenerationRequest): Promise<{ requestId: string }> {
    return this.submitRaw(model.endpoint, buildInput(model, req));
  }

  async submitRaw(endpoint: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    this.ensureConfigured();
    try {
      const { request_id } = await fal.queue.submit(endpoint, { input });
      return { requestId: request_id };
    } catch (e) {
      throw new StudioError("provider_error", `fal ha rifiutato la richiesta (${endpoint}): ${describe(e)}`);
    }
  }

  async pollRaw(endpoint: string, requestId: string): Promise<RawPollResult> {
    this.ensureConfigured();
    try {
      const status = await fal.queue.status(endpoint, { requestId });
      if (status.status !== "COMPLETED") return { state: "running" };
      const result = await fal.queue.result(endpoint, { requestId });
      return { state: "done", data: result.data };
    } catch (e) {
      return { state: "failed", error: describe(e) };
    }
  }

  async poll(model: ModelConfig, requestId: string): Promise<PollResult> {
    const r = await this.pollRaw(model.endpoint, requestId);
    if (r.state !== "done") return r;
    const url = getPath(r.data, model.output.urlPath);
    if (typeof url !== "string") {
      return {
        state: "failed",
        error: `Risposta senza URL al percorso "${model.output.urlPath}". Controlla il campo output.urlPath in config/models.json. Risposta: ${JSON.stringify(r.data).slice(0, 300)}`,
      };
    }
    return { state: "done", outputUrl: url, raw: r.data };
  }

  async upload(filePath: string): Promise<string> {
    this.ensureConfigured();
    const buf = await readFile(filePath);
    const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    const blob = new Blob([new Uint8Array(buf)], { type });
    try {
      return await fal.storage.upload(new File([blob], basename(filePath), { type }));
    } catch (e) {
      throw new StudioError("provider_error", `Upload su fal non riuscito per ${basename(filePath)}: ${describe(e)}`);
    }
  }
}
