import { basename } from "node:path";
import type { ModelConfig } from "../models.js";
import type { GenerationRequest, MediaProvider, PollResult, RawPollResult } from "./types.js";

export interface MockSubmission {
  model: ModelConfig;
  request: GenerationRequest;
  requestId: string;
}

/**
 * Provider finto per test e prove a secco: non fa chiamate di rete e non spende nulla.
 * Ogni richiesta risulta "in corso" per `pollsBeforeDone` interrogazioni, poi completata.
 */
export class MockProvider implements MediaProvider {
  readonly name = "mock";
  readonly submissions: MockSubmission[] = [];
  readonly uploads: string[] = [];
  private counter = 0;
  private readonly polls = new Map<string, number>();
  private readonly failing = new Set<string>();
  /** Chiamate generiche (giudici) ricevute. */
  readonly rawSubmissions: { endpoint: string; input: Record<string, unknown>; requestId: string }[] = [];
  /** Risposte dei giudici per endpoint; se manca, il giudice approva. */
  readonly judgeReplies = new Map<string, unknown>();
  /** Fa fallire l'invio alla richiesta numero n (1 = la prossima). */
  private failSubmitAt: number | null = null;

  constructor(private readonly pollsBeforeDone = 1) {}

  /** L'invio numero `n` da ora (1 = il prossimo) verrà rifiutato. */
  failSubmit(n = 1): void {
    this.failSubmitAt = this.counter + n;
  }

  /** La prossima richiesta fallirà al poll. */
  failNext(): void {
    this.failing.add(`mock-${this.counter + 1}`);
  }

  async submit(model: ModelConfig, request: GenerationRequest): Promise<{ requestId: string }> {
    if (this.failSubmitAt !== null && this.counter + 1 === this.failSubmitAt) {
      this.failSubmitAt = null;
      this.counter++;
      throw new Error("Invio rifiutato dal provider mock");
    }
    const requestId = `mock-${++this.counter}`;
    this.submissions.push({ model, request, requestId });
    this.polls.set(requestId, 0);
    return { requestId };
  }

  async poll(model: ModelConfig, requestId: string): Promise<PollResult> {
    const n = (this.polls.get(requestId) ?? 0) + 1;
    this.polls.set(requestId, n);
    if (n <= this.pollsBeforeDone) return { state: "running" };
    if (this.failing.has(requestId)) return { state: "failed", error: "Errore simulato dal provider mock" };
    const ext = model.kind === "video" ? "mp4" : model.kind === "image" ? "png" : "mp3";
    return { state: "done", outputUrl: `mock://${model.id}/${requestId}.${ext}` };
  }

  async submitRaw(endpoint: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    const requestId = `mock-raw-${++this.counter}`;
    this.rawSubmissions.push({ endpoint, input, requestId });
    this.polls.set(requestId, 0);
    return { requestId };
  }

  async pollRaw(endpoint: string, requestId: string): Promise<RawPollResult> {
    const n = (this.polls.get(requestId) ?? 0) + 1;
    this.polls.set(requestId, n);
    if (n <= this.pollsBeforeDone) return { state: "running" };
    return { state: "done", data: this.judgeReplies.get(endpoint) ?? { output: '{"verdict":"pass","issues":[]}' } };
  }

  async upload(filePath: string): Promise<string> {
    this.uploads.push(filePath);
    return `mock://upload/${basename(filePath)}`;
  }
}
