import type { Element, ElementImage, Scene } from "./domain/types.js";

/**
 * Compilatore dei prompt: sostituisce le menzioni `@handle` con il nome
 * dell'element e allega descrizione e immagini di riferimento. È l'equivalente
 * delle "chiocciole" di Higgsfield.
 */

// Una menzione è @ seguita da lettere/numeri separati da trattini; non conta se preceduta da una parola (email).
const MENTION_RE = /(?<![\w@.])@([a-z0-9]+(?:-[a-z0-9]+)*)/gi;

export function extractMentions(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) seen.add(m[1]!.toLowerCase());
  return [...seen];
}

export interface ResolvedMentions {
  elements: Element[];
  unknown: string[];
}

export function resolveMentions(
  texts: string[],
  lookup: (handle: string) => Element | null,
  extraHandles: string[] = [],
): ResolvedMentions {
  const handles = new Set<string>();
  for (const t of texts) for (const h of extractMentions(t)) handles.add(h);
  for (const h of extraHandles) handles.add(h.toLowerCase());
  const elements: Element[] = [];
  const unknown: string[] = [];
  for (const h of handles) {
    const el = lookup(h);
    if (el) elements.push(el);
    else unknown.push(h);
  }
  return { elements, unknown };
}

export interface ReferencePick {
  element: Element;
  image: ElementImage;
}

export type ReferenceRole = ElementImage["role"];

/** Ruoli consigliati in base all'inquadratura; i progetti esistenti usano ancora primary/sheet/extra. */
export function referenceRolesForScene(scene: Pick<Scene, "shotType" | "title" | "visualPrompt" | "actionStart" | "camera">): ReferenceRole[] {
  const text = [scene.title, scene.visualPrompt, scene.actionStart, scene.camera].join(" ").toLowerCase();
  const has = (...words: string[]) => words.some((word) => text.includes(word));
  if (scene.shotType === "packshot" || scene.shotType === "product") return ["front", "detail", "primary", "sheet", "side", "rear", "extra"];
  if (scene.shotType === "vehicle") {
    if (has("da dietro", "from behind", "rear", "posteriore")) return ["rear", "three_quarter_rear", "side_right", "primary", "front", "interior", "sheet", "extra"];
    if (has("di fianco", "laterale", "side", "profile", "profilo")) return ["side_right", "side", "three_quarter_rear", "primary", "front", "rear", "interior", "sheet", "extra"];
    if (has("abitacolo", "interior", "volante", "driver", "sedile")) return ["interior", "side_right", "front", "primary", "rear", "sheet", "extra"];
    return ["side_right", "three_quarter_rear", "front", "primary", "rear", "interior", "sheet", "extra"];
  }
  if (scene.shotType === "character") return ["front", "three_quarter_front", "primary", "sheet", "side", "detail", "extra"];
  if (scene.shotType === "landscape") return ["wide", "primary", "sheet", "side", "rear", "extra"];
  return ["primary", "front", "side_right", "three_quarter_front", "three_quarter_rear", "sheet", "detail", "extra"];
}

/** Sceglie prima la vista più adatta alla scena, poi completa con le altre reference. */
export function pickReferences(elements: Element[], max: number, preferredRoles: ReferenceRole[] = []): ReferencePick[] {
  const picks: ReferencePick[] = [];
  const roleRank = new Map(preferredRoles.map((role, index) => [role, index]));
  const rank = (image: ElementImage) =>
    roleRank.get(image.role) ?? (preferredRoles.length ? preferredRoles.length + image.position : image.role === "primary" ? -1 : image.position);
  const best = (element: Element) => [...element.images].sort((a, b) => rank(a) - rank(b) || a.position - b.position)[0];
  for (const element of elements) {
    const image = best(element);
    if (image && picks.length < max) picks.push({ element, image });
  }
  for (const element of elements) {
    for (const image of [...element.images].sort((a, b) => rank(a) - rank(b) || a.position - b.position)) {
      if (picks.length >= max) return picks;
      if (!picks.some((p) => p.image.id === image.id)) picks.push({ element, image });
    }
  }
  return picks;
}

export interface RenderOptions {
  text: string;
  elements: Element[];
  styleNote?: string;
  /** Aggiunge le schede degli element (usato per i keyframe; per i clip basta il testo). */
  includeNotes: boolean;
  /** Immagini di riferimento nell'ordine in cui sono inviate al modello. */
  references?: ReferencePick[];
  /** Altre immagini di riferimento (asset di progetto), inviate dopo quelle degli element. */
  extraReferences?: { name: string; description: string }[];
  /** Come scrivere un element al posto della sua menzione (default: il nome). */
  mentionLabel?: (element: Element) => string;
}

export function renderPrompt(opts: RenderOptions): string {
  const byHandle = new Map(opts.elements.map((e) => [e.handle, e]));
  const body = opts.text.replace(MENTION_RE, (whole, handle: string) => {
    const el = byHandle.get(handle.toLowerCase());
    if (!el) return whole;
    return opts.mentionLabel ? opts.mentionLabel(el) : el.name;
  });

  const parts = [body.trim()];
  if (opts.styleNote?.trim()) parts.push(`Style: ${opts.styleNote.trim()}`);
  if (!opts.includeNotes) return parts.join("\n\n");

  const refs = opts.references ?? [];
  const lines = refs.map((r, i) => `Reference image ${i + 1} shows ${r.element.name} (${r.element.kind}).`);
  (opts.extraReferences ?? []).forEach((r, i) => {
    const desc = r.description.trim();
    lines.push(`Reference image ${refs.length + i + 1}: ${r.name}${desc ? ` (${desc})` : ""}.`);
  });
  if (lines.length) parts.push(lines.join("\n"));

  if (opts.elements.length) {
    const notes = opts.elements.map((e) => `- ${e.name} (${e.kind}): ${e.description.trim()}`);
    parts.push("Keep every element below identical to its reference image and respect its rules exactly.\n" + notes.join("\n"));
  }
  return parts.join("\n\n");
}
