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
  /** Un prodotto cambia stato nella clip ma il modello lo vede solo nel primo frame. */
  | "reference_required"
  /** Alcune varianti sono partite, poi il provider ha rifiutato le altre. */
  | "partial_submit"
  /** Deroghe, aumenti di budget e superamenti di spesa li decide solo l'utente (parole testuali in userApproval). */
  | "user_approval_required"
  /** Prima clip con un modello nel progetto: una sola prova alla volta, finché l'utente non ne approva una. */
  | "pilot_required"
  /** La scena ha raggiunto il suo tetto di spesa: ripensa l'inquadratura invece di rigenerarla. */
  | "scene_budget_exceeded";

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
