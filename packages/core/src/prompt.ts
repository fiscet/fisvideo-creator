import type { Element, ElementImage, Scene } from "./domain/types.js";

/**
 * Prompt compiler: replaces `@handle` mentions with the element's name and
 * attaches the description and reference images. It is the equivalent of
 * Higgsfield's "@" mentions.
 */

// A mention is @ followed by letters/numbers separated by hyphens; it does not count when preceded by a word (email).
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

/** Recommended roles based on the shot; existing projects still use primary/sheet/extra. (The keyword lists match both English and Italian scene text.) */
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

/** Picks the view that best fits the scene first, then completes with the other references. */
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
  /** Adds the element sheets (used for keyframes; for clips the text is enough). */
  includeNotes: boolean;
  /** Reference images in the order they are sent to the model. */
  references?: ReferencePick[];
  /** Other reference images (project assets), sent after those of the elements. */
  extraReferences?: { name: string; description: string }[];
  /** How to write an element in place of its mention (default: the name). */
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
