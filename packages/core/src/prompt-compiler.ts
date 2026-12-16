import type { PromptSection } from "./direction.js";
import type { DocUnit } from "./project-docs.js";
import { findConflicts, isDuplicate, similarity, type Conflict, type TextRef } from "./text-analysis.js";

/**
 * Prompt compiler: the single place where the text sent to an image or video model is assembled.
 * Deterministic: the same scene, documents and settings always give the same prompt and the same trace.
 *
 * Priority hierarchy (a lower number wins every conflict and is never dropped to save space):
 *   1 permanent project rules (fixed rules, geography, element rules, Bible sections)
 *   2 scene constraints (the scene's own fields)
 *   3 technical rules of the model/engine that are prompt-bound
 *   4 style
 *   5 extra instructions of the user
 * Operational rules (costs, approvals, checks) are never prompt-bound unless a promptSources entry says so.
 *
 * What the compiler never does: truncate text, or resolve a conflict silently. Conflicts are reported; text
 * that does not fit is reduced only by dropping non-fundamental sections, and what is left over is reported.
 */

export type PromptOrigin = "scene" | "project" | "doc" | "user" | "system";

export interface CompiledSection {
  label: string;
  text: string;
  level: 1 | 2 | 3 | 4 | 5;
  fundamental: boolean;
  origin: PromptOrigin;
  sourceId?: string;
  /** Legacy priority of the scene sections: among droppable ones, the highest goes first. */
  dropOrder: number;
}

/** Level and droppability of the scene sections built by direction.ts. */
const SCENE_LABELS: Record<string, { level: 1 | 2; fundamental: boolean; origin: PromptOrigin }> = {
  hard_rules: { level: 1, fundamental: true, origin: "project" },
  geography: { level: 1, fundamental: true, origin: "project" },
  restrictions: { level: 1, fundamental: true, origin: "system" },
  identity: { level: 1, fundamental: true, origin: "project" },
  anchor: { level: 2, fundamental: true, origin: "system" },
  base: { level: 2, fundamental: true, origin: "scene" },
  frame: { level: 2, fundamental: true, origin: "scene" },
  end: { level: 2, fundamental: true, origin: "scene" },
  camera: { level: 2, fundamental: true, origin: "scene" },
  never: { level: 2, fundamental: true, origin: "scene" },
  blocking: { level: 2, fundamental: true, origin: "scene" },
  cast: { level: 2, fundamental: false, origin: "scene" },
  state: { level: 2, fundamental: false, origin: "scene" },
  acting: { level: 2, fundamental: false, origin: "scene" },
};

export interface CompileInput {
  /** Sections from keyframeSections / clipSections, in prompt order. */
  sections: PromptSection[];
  /** Pieces of the project documents selected for this generation. */
  docUnits: DocUnit[];
  /** Extra instructions of the user for this generation (level 5). */
  userInstructions?: string;
  /** Texts that reach the model by another route (element descriptions and rules): used to avoid repeating them. */
  alsoSent?: TextRef[];
  /** Wraps the joined sections into the final prompt (style note, reference lines, element notes). */
  render: (text: string) => string;
  /** Quality limit (clips). Exceeding it is reported; fundamental sections are not removed for it. */
  softLimit?: number;
  /** Hard limit of the model. Exceeding it is an error: nothing is truncated. */
  hardLimit?: number;
}

export interface CompileTrace {
  label: string;
  origin: PromptOrigin;
  level: number;
  sourceId?: string;
  chars: number;
}

export interface CompileResult {
  prompt: string;
  length: number;
  softLimit: number | null;
  hardLimit: number | null;
  included: CompileTrace[];
  dropped: { label: string; reason: string }[];
  duplicates: { dropped: string; keptIn: string }[];
  conflicts: Conflict[];
  /** Problems to fix before generating: shown as warnings by estimate_cost. */
  warnings: string[];
  /** The prompt cannot be sent as is (over the hard limit). */
  errors: string[];
  /** Longer than the quality limit even after the allowed reductions: sending it needs the user's confirmation. */
  overLimit: boolean;
}

const join = (secs: CompiledSection[]) => secs.map((s) => s.text).join("\n");

function fromScene(s: PromptSection): CompiledSection {
  const meta = SCENE_LABELS[s.label] ?? { level: 2 as const, fundamental: s.priority <= 1, origin: "scene" as const };
  return { label: s.label, text: s.text, level: meta.level, fundamental: meta.fundamental, origin: meta.origin, dropOrder: s.priority };
}

/** One section per promptSources entry; duplicate pieces (against what is already in the prompt) are left out. */
function sectionsFromUnits(units: DocUnit[], reference: TextRef[], duplicates: CompileResult["duplicates"]): CompiledSection[] {
  const bySource = new Map<string, DocUnit[]>();
  for (const u of units) bySource.set(u.sourceId, [...(bySource.get(u.sourceId) ?? []), u]);
  const out: CompiledSection[] = [];
  for (const [sourceId, list] of bySource) {
    const kept: DocUnit[] = [];
    for (const u of list) {
      const twin = [...reference, ...kept.map((k) => ({ id: k.id, text: k.text }))].find((r) => isDuplicate(u.text, r.text));
      if (twin) duplicates.push({ dropped: u.id, keptIn: twin.id });
      else kept.push(u);
    }
    if (!kept.length) continue;
    const first = list[0]!;
    const asList = kept.length > 1 || /^\d+\./.test(first.text) ? true : false;
    const text = kept.length === 1 && first.placement === "afterBase" ? kept[0]!.text : asList ? `${first.heading}:\n${kept.map((k) => `- ${k.text}`).join("\n")}` : kept[0]!.text;
    out.push({ label: sourceId, text, level: first.level as CompiledSection["level"], fundamental: first.fundamental, origin: "doc", sourceId, dropOrder: first.level });
  }
  return out;
}

export function compilePrompt(input: CompileInput): CompileResult {
  const duplicates: CompileResult["duplicates"] = [];
  const base = input.sections.map(fromScene);
  const reference: TextRef[] = [...base.map((s) => ({ id: s.label, text: s.text })), ...(input.alsoSent ?? [])];

  const docSections = sectionsFromUnits(input.docUnits, reference, duplicates);
  const user = input.userInstructions?.trim();
  const userSections: CompiledSection[] = [];
  if (user) {
    const twin = reference.find((r) => isDuplicate(user, r.text));
    if (twin) duplicates.push({ dropped: "user instructions", keptIn: twin.id });
    else userSections.push({ label: "user", text: user, level: 5, fundamental: false, origin: "user", dropOrder: 5 });
  }

  // Order: scene sections as built; doc sections after the base (afterBase) or before the closing restrictions (end); user last.
  const placement = new Map(input.docUnits.map((u) => [u.sourceId, u.placement]));
  let sections = [...base];
  for (const d of docSections) {
    if (placement.get(d.sourceId!) === "afterBase") {
      const i = sections.map((s) => s.label).lastIndexOf("base");
      sections.splice(i + 1, 0, d);
    } else {
      const i = sections.findIndex((s) => s.label === "restrictions");
      sections.splice(i === -1 ? sections.length : i, 0, d);
    }
  }
  sections.push(...userSections);

  const warnings: string[] = [];
  const errors: string[] = [];
  const dropped: CompileResult["dropped"] = [];

  // Conflicts: compare every pair on different levels, the lower level number is the stronger one.
  const conflicts: Conflict[] = [];
  const texts = [...sections.map((s) => ({ ref: { id: `${s.label}${s.sourceId ? "" : ""}`, text: s.text }, level: s.level })), ...(input.alsoSent ?? []).map((r) => ({ ref: r, level: 1 }))];
  for (const a of texts) for (const b of texts) if (a.level < b.level) conflicts.push(...findConflicts(a.ref, b.ref));
  for (const c of conflicts) warnings.push(`Conflict: ${c.message} The stronger instruction wins; fix the weaker one.`);

  // Fit: only non-fundamental sections can go, weakest level first, then highest drop order, latest first.
  const limit = Math.min(input.softLimit ?? Infinity, input.hardLimit ?? Infinity);
  const full = sections;
  let prompt = input.render(join(sections));
  const removed: CompiledSection[] = [];
  while (Number.isFinite(limit) && prompt.length > limit) {
    const candidates = sections.filter((s) => !s.fundamental);
    if (!candidates.length) break;
    const worst = candidates.reduce((w, s) => (s.level > w.level || (s.level === w.level && s.dropOrder >= w.dropOrder) ? s : w));
    sections = sections.filter((s) => s !== worst);
    removed.push(worst);
    prompt = input.render(join(sections));
  }
  // Restore pass: what was removed first is the weakest, but a small section may still fit once a bigger one is gone.
  for (const back of [...removed].reverse()) {
    const trial = full.filter((s) => sections.includes(s) || s === back);
    if (input.render(join(trial)).length <= limit) {
      sections = trial;
      removed.splice(removed.indexOf(back), 1);
    }
  }
  prompt = input.render(join(sections));
  for (const r of removed) dropped.push({ label: r.label, reason: `over the ${limit}-character limit` });
  if (dropped.length) warnings.push(`Prompt too long: sections dropped to fit ${limit} characters: ${dropped.map((d) => d.label).join(", ")}.`);
  if (input.softLimit !== undefined && prompt.length > input.softLimit) {
    warnings.push(`Prompt is ${prompt.length} characters, over the ${input.softLimit} limit, and only fundamental sections are left: shorten the scene text (nothing was cut).`);
  }
  if (input.hardLimit !== undefined && prompt.length > input.hardLimit) {
    errors.push(`Prompt is ${prompt.length} characters, over the model limit of ${input.hardLimit}: shorten the scene text (nothing was cut).`);
  }

  return {
    prompt,
    length: prompt.length,
    softLimit: input.softLimit ?? null,
    hardLimit: input.hardLimit ?? null,
    included: sections.map((s) => ({ label: s.label, origin: s.origin, level: s.level, sourceId: s.sourceId, chars: s.text.length })),
    dropped,
    duplicates,
    conflicts,
    warnings,
    errors,
    overLimit: input.softLimit !== undefined && prompt.length > input.softLimit,
  };
}

export { similarity };
