export type StudioErrorCode =
  | "not_found"
  | "invalid_input"
  | "unknown_element"
  | "budget_exceeded"
  | "missing_api_key"
  | "model_error"
  | "provider_error"
  /** The quality check rejected the asset: regenerate it or get a justified waiver. */
  | "qa_failed"
  /** The asset has no passing QA check yet. */
  | "qa_required"
  /** A product changes state in the clip but the model only sees it in the first frame. */
  | "reference_required"
  /** Some variants were sent, then the provider rejected the others. */
  | "partial_submit"
  /** Waivers, budget increases and overspending are decided only by the user (their exact words go in userApproval). */
  | "user_approval_required"
  /** First clip with a model in the project: one test at a time, until the user approves one. */
  | "pilot_required"
  /** The compiled prompt exceeds the model limit even after the allowed reductions: nothing is truncated. */
  | "prompt_too_long"
  /** The prompt is over the quality limit of the project: sending it needs the user's confirmation. */
  | "prompt_over_limit"
  /** The scene reached its spending cap: rethink the shot instead of regenerating it. */
  | "scene_budget_exceeded";

/** "Expected" error: the message is meant to be read by a person or an assistant. */
export class StudioError extends Error {
  constructor(
    public readonly code: StudioErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StudioError";
  }
}
