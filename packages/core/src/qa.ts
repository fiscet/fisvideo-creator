import type { ContinuityState, QaVerdict, Review, ReviewIssue, ReviewTarget, Scene, Verdict } from "./domain/types.js";
import { blockingLine, type ShotState } from "./direction.js";

/**
 * Controlli di qualità: prompt per i modelli giudici, lettura delle risposte e verdetto finale.
 * L'intento arriva sempre dalla scaletta (mai scritto a mano), così il giudice confronta il
 * risultato con quello che era stato chiesto davvero.
 */

export interface JudgeContext {
  target: ReviewTarget;
  brief: string;
  geography: string;
  /** Regole fisse del progetto: il giudice le verifica una per una. */
  invariants?: string[];
  /** Regole e divieti del progetto (dalla bibbia). */
  rules: string;
  scene: Pick<Scene, "position" | "title" | "shotType" | "visualPrompt" | "motionPrompt" | "camera" | "actionStart" | "actionEnd" | "mustNot" | "transition" | "screenDirection"> &
    Partial<Pick<Scene, "blocking" | "acting">>;
  /** Prodotti (element di tipo prop) citati nella scena: la loro fedeltà si controlla a parte. */
  products?: { name: string; description: string }[];
  /** Immagini di riferimento allegate dopo il media da giudicare (solo giudici di immagini). */
  referenceLabels?: string[];
  state: ShotState;
  /** Solo per i tagli: la scena che precede. */
  previous?: (Pick<Scene, "position" | "title" | "actionEnd" | "screenDirection"> & Partial<Pick<Scene, "blocking">>) | null;
}

export const JUDGE_SYSTEM = [
  "You are a strict quality-control supervisor for AI-generated commercial video. Your job is to FIND DEFECTS, not to describe the media.",
  "Check: 1) mismatch with the intended shot; 2) physically impossible or implausible motion (objects moving without cause, doors opening or closing by themselves, vehicles moving as if driven when they should not, people walking or running backwards, sliding feet); 3) perspective and scale errors (things that look placed on objects they do not touch, wrong size); 4) object permanence (props appearing, disappearing, morphing, changing position); 5) geography errors (wrong lane or side, vehicles oblique across the road, roads that appear or change shape, wrong side of a car used); 6) violations of the required state and of the forbidden list; 7) anatomy and identity glitches.",
  "Be skeptical: if something is ambiguous, report it with low severity. Use severity high for anything that breaks the story or physics, medium for clearly visible errors, low for minor artifacts.",
  'The LAST thing in your answer must be a JSON code block: {"verdict":"pass"|"fail","checks":[{"rule":"...","ok":true|false|"n/a","evidence":"..."}],"issues":[{"t_start":seconds|null,"t_end":seconds|null,"category":"intent|physics|perspective|object|geography|state|anatomy","severity":"high|medium|low","description":"..."}]}',
  'When mandatory checks are given, answer every one of them in "checks", in the same order, after looking for it explicitly in the image (for a car: which side the steering wheel is on, which lane the car is in, which way its nose points). ok is true, false or "n/a". Use "n/a" only when the rule cannot apply to this frame: its subject is not meant to be in this shot, or is too small or far away to judge. When the subject is clearly visible but the detail is hidden or ambiguous, set ok to false and say why in evidence. A missing subject that the shot requires is reported in issues, not by failing unrelated checks.',
].join("\n");

const list = (state: ContinuityState) =>
  Object.entries(state)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

/** Prompt (e prompt di sistema) per un giudice. `maxChars` limita il prompt finale tagliando le regole e il brief. */
export function buildJudgePrompt(ctx: JudgeContext, opts: { maxChars?: number; systemInPrompt?: boolean } = {}): { system: string; prompt: string } {
  const s = ctx.scene;
  const head =
    ctx.target === "keyframe"
      ? `This image is the FIRST FRAME of shot ${s.position} ("${s.title}"). It will be animated into a video clip, so every error here propagates.`
      : ctx.target === "clip"
        ? `This video is shot ${s.position} ("${s.title}").`
        : `Image 1 is the LAST frame of shot ${ctx.previous?.position ?? s.position - 1} ("${ctx.previous?.title ?? "previous"}"). Image 2 is the FIRST frame of shot ${s.position} ("${s.title}"). Check continuity across the cut: positions and orientation of people and vehicles, doors, props in hands, lighting, geography, screen direction. A small change of camera angle is fine; a change of state is not.`;

  const intent: string[] = [];
  if (ctx.target !== "cut") {
    intent.push(`Shot type: ${s.shotType}.`);
    intent.push(`Intended picture: ${s.visualPrompt}`);
    if (ctx.target === "clip" && s.motionPrompt) intent.push(`Intended action: ${s.motionPrompt}`);
    if (s.camera) intent.push(`Camera: ${s.camera}`);
    if (s.actionStart) intent.push(`First frame must show: ${s.actionStart}`);
    if (ctx.target === "clip" && s.actionEnd) intent.push(`Last frame must show: ${s.actionEnd}`);
  } else {
    if (ctx.previous?.actionEnd) intent.push(`Shot ${ctx.previous.position} ends with: ${ctx.previous.actionEnd}`);
    if (s.actionStart) intent.push(`Shot ${s.position} starts with: ${s.actionStart}`);
    intent.push(`Transition type: ${s.transition}.`);
    if (ctx.previous?.screenDirection || s.screenDirection) {
      intent.push(`Screen direction: ${ctx.previous?.screenDirection ?? "unspecified"} -> ${s.screenDirection ?? "unspecified"}.`);
    }
  }

  const stateLines: string[] = [];
  const startState = ctx.target === "cut" ? ctx.state.start : ctx.state.start;
  if (Object.keys(startState).length) stateLines.push(`Required state at the ${ctx.target === "clip" ? "start" : ctx.target === "cut" ? "cut" : "frame"}:\n${list(startState)}`);
  if (ctx.target === "clip") {
    if (ctx.state.changes.length) {
      stateLines.push(`Only these changes may happen during the clip:\n${ctx.state.changes.map((c) => `- ${c.key}: ${c.from ?? "(not set)"} -> ${c.to}`).join("\n")}`);
    } else {
      stateLines.push("No state change is expected during the clip.");
    }
  }
  if (s.mustNot.length && ctx.target !== "cut") stateLines.push(`Forbidden in this shot: ${s.mustNot.join("; ")}.`);
  // Posizioni attese in coordinate di schermo (lato dello spettatore).
  const b = s.blocking;
  if (b?.start.length && ctx.target !== "cut") {
    stateLines.push(`Expected positions (viewer's left/right) at the ${ctx.target === "clip" ? "start" : "frame"}: ${b.start.map(blockingLine).join("; ")}.`);
    if (ctx.target === "clip" && b.end.length) stateLines.push(`Expected positions at the end: ${b.end.map(blockingLine).join("; ")}.`);
  }
  if (ctx.target === "cut") {
    const pe = ctx.previous?.blocking?.end;
    if (pe?.length) stateLines.push(`Positions at the end of the previous shot: ${pe.map(blockingLine).join("; ")}.`);
    if (b?.start.length) stateLines.push(`Positions at the start of this shot: ${b.start.map(blockingLine).join("; ")}.`);
  }
  if (s.acting && ctx.target === "clip") {
    stateLines.push(`Acting task: ${s.acting} Flag frozen or glassy stares, mugging, and faces that do not follow the task.`);
  }
  if (ctx.products?.length) {
    const where = ctx.target === "clip" ? " in the first, middle and last frame" : "";
    stateLines.push(
      `Hero product check${where}: ${ctx.products.map((p) => `${p.name} (${p.description})`).join("; ")}. Any change of shape, hardware, color, pattern, proportions or logo position is severity high, and so is the product being hidden, deformed or appearing from nowhere.`,
    );
  }
  if (ctx.referenceLabels?.length) {
    stateLines.push(`Image 1 is the frame to check. The other images are references, not frames to judge: ${ctx.referenceLabels.map((l, i) => `image ${i + 2} = ${l}`).join("; ")}.`);
  }

  if (ctx.invariants?.length) {
    stateLines.push(`Mandatory checks (each violation is severity high):\n${ctx.invariants.map((r, i) => `${i + 1}. ${r}`).join("\n")}`);
  }
  const tail = "Find all defects.";
  const build = (rules: string, brief: string, geo: string) =>
    [
      head,
      brief ? `Story: ${brief}` : "",
      geo ? `Location geography: ${geo}` : "",
      intent.join("\n"),
      stateLines.join("\n"),
      rules ? `Project rules:\n${rules}` : "",
      tail,
    ]
      .filter(Boolean)
      .join("\n\n");

  const system = JUDGE_SYSTEM;
  const assemble = (body: string) => (opts.systemInPrompt ? `${system}\n\n${body}` : body);
  let rules = ctx.rules.trim();
  let brief = ctx.brief.trim();
  let geo = ctx.geography.trim();
  let prompt = assemble(build(rules, brief, geo));
  // Se il prompt è troppo lungo si accorciano, nell'ordine, regole, brief e geografia.
  const max = opts.maxChars;
  if (max) {
    for (const cut of ["rules", "brief", "geo"] as const) {
      if (prompt.length <= max) break;
      const excess = prompt.length - max + 20;
      if (cut === "rules") rules = rules.length > excess ? `${rules.slice(0, rules.length - excess)}…` : "";
      if (cut === "brief") brief = brief.length > excess ? `${brief.slice(0, brief.length - excess)}…` : "";
      if (cut === "geo") geo = geo.length > excess ? `${geo.slice(0, geo.length - excess)}…` : "";
      prompt = assemble(build(rules, brief, geo));
    }
    if (prompt.length > max) prompt = prompt.slice(0, max);
  }
  return { system, prompt };
}

const SEVERITIES = new Set(["high", "medium", "low"]);

/** Estrae l'ultimo oggetto JSON con un campo "verdict" da un testo (anche dentro un blocco ```json). */
function lastJsonObject(text: string): Record<string, unknown> | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]!);
  const candidates = [...blocks.reverse()];
  // Oggetti {...} bilanciati nel testo, dall'ultimo al primo.
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
  for (const start of starts.reverse()) {
    let depth = 0;
    let inStr = false;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (ch === "\\") j++;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        candidates.push(text.slice(start, j + 1));
        break;
      }
    }
    if (candidates.length > blocks.length + 5) break;
  }
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c.trim()) as unknown;
      if (obj && typeof obj === "object" && "verdict" in (obj as object)) return obj as Record<string, unknown>;
    } catch {
      /* prossimo candidato */
    }
  }
  return null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : null);

/**
 * Risposta JSON troncata (il giudice ha esaurito i token): recupera il verdetto dichiarato e i
 * controlli completi letti fin lì. Un "fail" troncato resta "fail" con i problemi trovati; un "pass"
 * troncato diventa "unknown", perché i controlli mancanti non sono stati visti.
 */
export function salvageTruncatedJudge(text: string): ReturnType<typeof parseJudgeOutput> | null {
  const m = /"verdict"\s*:\s*"(pass|fail)"/i.exec(text);
  if (!m) return null;
  const checks: { rule: string; ok: boolean | "n/a"; evidence: string }[] = [];
  const re = /\{\s*"rule"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"ok"\s*:\s*(true|false|null|"[^"]*")\s*,\s*"evidence"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  for (const c of text.matchAll(re)) {
    const raw = (c[2] ?? "").replace(/"/g, "").toLowerCase();
    const ok: boolean | "n/a" = raw === "true" ? true : raw === "false" ? false : "n/a";
    checks.push({ rule: c[1] ?? "", ok, evidence: c[3] ?? "" });
  }
  const issues: ReviewIssue[] = checks
    .filter((c) => c.ok === false)
    .map((c) => ({ tStart: null, tEnd: null, category: "invariant", severity: "high" as const, description: `Regola fissa violata: ${c.rule}${c.evidence ? ` (${c.evidence})` : ""}` }));
  issues.push({ tStart: null, tEnd: null, category: "other", severity: "low", description: "Risposta del giudice troncata: controlli incompleti." });
  const said = (m[1] ?? "").toLowerCase();
  const verdict: Verdict = said === "fail" || issues.some((i) => i.severity !== "low") ? "fail" : "unknown";
  return { verdict, issues, structured: false, checks };
}

/**
 * Legge la risposta di un giudice. Il verdetto finale è "fail" se il giudice boccia o segnala
 * almeno un problema di gravità alta o media; "pass" solo con problemi lievi o nessuno.
 */
export function parseJudgeOutput(text: string): { verdict: Verdict; issues: ReviewIssue[]; structured: boolean; checks: { rule: string; ok: boolean | "n/a"; evidence: string }[] } {
  const obj = lastJsonObject(text);
  if (!obj) {
    const salvaged = salvageTruncatedJudge(text);
    if (salvaged) return salvaged;
    const fail = /\bFAIL\b/.test(text);
    const pass = /\bPASS\b/.test(text);
    return { verdict: fail ? "fail" : pass ? "pass" : "unknown", issues: [], structured: false, checks: [] };
  }
  const rawIssues = Array.isArray(obj.issues) ? (obj.issues as Record<string, unknown>[]) : [];
  const issues: ReviewIssue[] = rawIssues.map((i) => {
    const sev = String(i.severity ?? "medium").toLowerCase();
    return {
      tStart: num(i.t_start ?? i.tStart),
      tEnd: num(i.t_end ?? i.tEnd),
      category: String(i.category ?? "other"),
      severity: (SEVERITIES.has(sev) ? sev : "medium") as ReviewIssue["severity"],
      description: String(i.description ?? ""),
    };
  });
  // Ogni regola fissa non rispettata diventa un problema grave.
  const checks = (Array.isArray(obj.checks) ? (obj.checks as Record<string, unknown>[]) : []).map((c) => {
    const raw = String(c.ok ?? "").toLowerCase();
    const na = c.ok === null || raw === "n/a" || raw === "na" || raw === "not applicable";
    return {
      rule: String(c.rule ?? ""),
      ok: na ? ("n/a" as const) : c.ok === true || raw === "true",
      evidence: String(c.evidence ?? ""),
    };
  });
  for (const c of checks.filter((x) => x.ok === false)) {
    issues.push({ tStart: null, tEnd: null, category: "invariant", severity: "high", description: `Regola fissa violata: ${c.rule}${c.evidence ? ` (${c.evidence})` : ""}` });
  }
  const said = String(obj.verdict ?? "").toLowerCase();
  const serious = issues.some((i) => i.severity !== "low");
  const verdict: Verdict = said === "fail" || serious ? "fail" : said === "pass" ? "pass" : "unknown";
  return { verdict, issues, structured: true, checks };
}

/** Verdetto complessivo di un gruppo di giudici: basta un "fail" per bocciare. */
export function combineVerdicts(reviews: Pick<Review, "status" | "verdict">[]): QaVerdict {
  if (!reviews.length) return "none";
  if (reviews.some((r) => r.status === "running")) return "pending";
  if (reviews.some((r) => r.verdict === "fail")) return "fail";
  if (reviews.some((r) => r.status === "failed" || r.verdict !== "pass")) return "unknown";
  return "pass";
}
