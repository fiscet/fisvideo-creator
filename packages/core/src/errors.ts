export type StudioErrorCode =
  | "not_found"
  | "invalid_input"
  | "unknown_element"
  | "budget_exceeded"
  | "missing_api_key"
  | "model_error"
  | "provider_error"
  /** Il controllo di qualità ha bocciato l'asset: serve rigenerare o una deroga motivata. */
  | "qa_failed"
  /** L'asset non ha ancora un controllo QA passato. */
  | "qa_required"
  /** Alcune varianti sono partite, poi il provider ha rifiutato le altre. */
  | "partial_submit";

/** Errore "atteso": il messaggio è pensato per essere letto da una persona o da un assistente. */
export class StudioError extends Error {
  constructor(
    public readonly code: StudioErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StudioError";
  }
}
