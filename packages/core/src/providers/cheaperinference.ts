import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { StudioError } from "../errors.js";
import { getPath, type ModelConfig } from "../models.js";
import { buildInput, type GenerationRequest, type MediaProvider, type PollResult, type RawPollResult } from "./types.js";

const DEFAULT_BASE_URL = "https://api.cheaperinference.com";

/** Video generation can take a long time: the server deadline is about 800 s. */
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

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

const EXT_BY_TYPE: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
};

type Job = { state: "running" } | { state: "done"; data: unknown } | { state: "failed"; error: string };

/** Error message with the HTTP status and the body of the response, when available. */
function describeHttp(status: number, body: string): string {
  let detail = body.slice(0, 600);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } };
    if (parsed.error?.message) detail = `${parsed.error.message}${parsed.error.code ? ` (${parsed.error.code})` : ""}`;
  } catch {
    /* not JSON: keep the raw text */
  }
  return `HTTP ${status} · ${detail}`;
}

/** Closest size supported by the OpenAI-style image endpoints for an "a:b" aspect ratio. */
export function sizeForAspectRatio(aspectRatio: string): string {
  const [w, h] = aspectRatio.split(":").map(Number);
  if (!w || !h) return "1024x1024";
  const ratio = w / h;
  if (ratio > 1.2) return "1536x1024";
  if (ratio < 0.83) return "1024x1536";
  return "1024x1024";
}

/**
 * CheaperInference (https://api.cheaperinference.com) answers every generation in a single HTTP call
 * that stays open until the result is ready. To fit the submit → poll contract of MediaProvider, the
 * call is started in the background and its outcome is kept in memory under a local request id.
 * A job in flight cannot be resumed after the process restarts: poll reports it as failed.
 *
 * `endpoint` in config/models.json is the API path (e.g. "/v1/videos/generations").
 */
export class CheaperInferenceProvider implements MediaProvider {
  readonly name = "cheaperinference";
  /** Files are sent inline as data URLs, so there is nothing worth caching in the database. */
  readonly inlineUploads = true;
  private readonly jobs = new Map<string, Job>();

  constructor(
    private readonly apiKey: string | undefined = process.env.CHEAPER_INFERENCE_API_KEY,
    private readonly baseUrl: string = process.env.CHEAPER_INFERENCE_BASE_URL ?? DEFAULT_BASE_URL,
  ) {}

  private requireKey(): string {
    if (!this.apiKey) {
      throw new StudioError(
        "missing_api_key",
        "CHEAPER_INFERENCE_API_KEY is not set. Copy .env.example to .env in the project folder and add your CheaperInference key.",
      );
    }
    return this.apiKey;
  }

  async submit(model: ModelConfig, req: GenerationRequest): Promise<{ requestId: string }> {
    return this.submitRaw(model.endpoint, buildInput(model, req));
  }

  async submitRaw(endpoint: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    const key = this.requireKey();
    const requestId = `ci-${randomUUID()}`;
    this.jobs.set(requestId, { state: "running" });
    void this.execute(key, endpoint, input).then(
      (data) => this.jobs.set(requestId, { state: "done", data }),
      (e: unknown) =>
        this.jobs.set(requestId, {
          state: "failed",
          error: e instanceof StudioError ? e.message : `CheaperInference request failed (${endpoint}): ${(e as Error).message}`,
        }),
    );
    return { requestId };
  }

  async pollRaw(_endpoint: string, requestId: string): Promise<RawPollResult> {
    const job = this.jobs.get(requestId);
    if (!job) {
      return {
        state: "failed",
        error:
          "The request was lost: the process restarted before CheaperInference answered. It replies in a single call and cannot be resumed, so generate it again.",
      };
    }
    return job;
  }

  async poll(model: ModelConfig, requestId: string): Promise<PollResult> {
    const r = await this.pollRaw(model.endpoint, requestId);
    if (r.state !== "done") return r;
    const url = getPath(r.data, model.output.urlPath);
    if (typeof url !== "string") {
      return {
        state: "failed",
        error: `Response without a URL at path "${model.output.urlPath}". Check output.urlPath in config/models.json. Response: ${JSON.stringify(r.data).slice(0, 300)}`,
      };
    }
    return { state: "done", outputUrl: url, raw: r.data };
  }

  /** Reference files travel inline as data URLs: the API has no general file upload. */
  async upload(filePath: string): Promise<string> {
    const buf = await readFile(filePath);
    const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    return `data:${type};base64,${buf.toString("base64")}`;
  }

  // ───────────────────────── HTTP ─────────────────────────

  private async execute(key: string, endpoint: string, input: Record<string, unknown>): Promise<unknown> {
    const body = this.shapeBody(endpoint, input);
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!res.ok) throw new StudioError("provider_error", `CheaperInference rejected the request (${endpoint}): ${describeHttp(res.status, await res.text())}`);

    // Speech and sound effects come back as the audio file itself.
    if (type.startsWith("audio/") || type === "application/octet-stream") {
      const file = await this.saveTemp(new Uint8Array(await res.arrayBuffer()), EXT_BY_TYPE[type] ?? ".mp3");
      return { audio: { url: file }, billing: { billed_cost_usd: res.headers.get("x-ci-billed-cost-usd") } };
    }

    const json = (await res.json()) as Record<string, unknown>;
    // Images may come back as base64 instead of a URL: write them to a temporary file.
    const images = json.data;
    if (Array.isArray(images)) {
      for (const item of images as { url?: string; b64_json?: string }[]) {
        if (!item.url && item.b64_json) item.url = await this.saveTemp(Buffer.from(item.b64_json, "base64"), ".png");
      }
    }
    return json;
  }

  /** Adapts the generic input to the shape of the endpoint (chat completions for the QA judges, image sizes). */
  private shapeBody(endpoint: string, input: Record<string, unknown>): Record<string, unknown> {
    if (endpoint === "/v1/chat/completions") {
      const { prompt, system_prompt, image_urls, video_urls, ...rest } = input as Record<string, unknown> & {
        prompt?: string;
        system_prompt?: string;
        image_urls?: string[];
        video_urls?: string[];
      };
      const content: unknown[] = [{ type: "text", text: prompt ?? "" }];
      for (const url of image_urls ?? []) content.push({ type: "image_url", image_url: { url } });
      for (const url of video_urls ?? []) content.push({ type: "video_url", video_url: { url } });
      const messages = [...(system_prompt ? [{ role: "system", content: system_prompt }] : []), { role: "user", content }];
      return { ...rest, messages };
    }
    if (endpoint.startsWith("/v1/images/")) {
      const { aspect_ratio, ...rest } = input as Record<string, unknown> & { aspect_ratio?: string };
      return { ...rest, ...(aspect_ratio && !rest.size ? { size: sizeForAspectRatio(aspect_ratio) } : {}) };
    }
    return input;
  }

  private async saveTemp(data: Uint8Array, ext: string): Promise<string> {
    const dir = join(tmpdir(), "fisvideo-creator");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${randomUUID()}${ext}`);
    await writeFile(file, data);
    return pathToFileURL(file).href;
  }
}
