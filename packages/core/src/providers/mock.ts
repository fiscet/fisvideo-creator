import { basename } from "node:path";
import type { ModelConfig } from "../models.js";
import type { GenerationRequest, MediaProvider, PollResult, RawPollResult } from "./types.js";

const PASS_REPLY = '{"verdict":"pass","issues":[]}';

export interface MockSubmission {
  model: ModelConfig;
  request: GenerationRequest;
  requestId: string;
}

/**
 * Fake provider for tests and dry runs: makes no network calls and spends nothing.
 * Every request stays "running" for `pollsBeforeDone` polls, then completes.
 */
export class MockProvider implements MediaProvider {
  readonly name = "mock";
  readonly submissions: MockSubmission[] = [];
  readonly uploads: string[] = [];
  private counter = 0;
  private readonly polls = new Map<string, number>();
  private readonly failing = new Set<string>();
  /** Generic calls (judges) received. */
  readonly rawSubmissions: { endpoint: string; input: Record<string, unknown>; requestId: string }[] = [];
  /** Judge replies per endpoint; if missing, the judge approves. */
  readonly judgeReplies = new Map<string, unknown>();
  /** Makes the submission of request number n fail (1 = the next one). */
  private failSubmitAt: number | null = null;

  constructor(private readonly pollsBeforeDone = 1) {}

  /** Submission number `n` from now (1 = the next one) will be rejected. */
  failSubmit(n = 1): void {
    this.failSubmitAt = this.counter + n;
  }

  /** The next request will fail at poll time. */
  failNext(): void {
    this.failing.add(`mock-${this.counter + 1}`);
  }

  async submit(model: ModelConfig, request: GenerationRequest): Promise<{ requestId: string }> {
    if (this.failSubmitAt !== null && this.counter + 1 === this.failSubmitAt) {
      this.failSubmitAt = null;
      this.counter++;
      throw new Error("Submission rejected by the mock provider");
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
    if (this.failing.has(requestId)) return { state: "failed", error: "Error simulated by the mock provider" };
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
    return { state: "done", data: this.judgeReplies.get(endpoint) ?? { output: PASS_REPLY, choices: [{ message: { content: PASS_REPLY } }] } };
  }

  async upload(filePath: string): Promise<string> {
    this.uploads.push(filePath);
    return `mock://upload/${basename(filePath)}`;
  }
}
