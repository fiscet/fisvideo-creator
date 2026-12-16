/**
 * Deterministic text analysis used by the prompt compiler and the document lint: duplicate detection and
 * a conservative conflict detector. No model involved: the same texts always give the same answer.
 */

const STOP = new Set(
  "the a an and or of to in on at by for with without from into onto is are be been being it its this that these those as than then there their his her she he they them not no never nor only also any all each every must should may can will would could just very more most such which who whom whose while when where what how both either".split(" "),
);
export const NEGATORS = new Set(["no", "never", "not", "without", "nor", "nothing", "nobody", "none", "neither", "cannot", "dont", "doesnt", "isnt", "arent", "wont", "avoid", "prevent"]);

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Content words: no stop words, no very short words, light plural folding. */
export function contentWords(text: string): string[] {
  return words(text)
    .filter((w) => w.length > 2 && !STOP.has(w) && !NEGATORS.has(w))
    .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** Overlap coefficient of the content words (0-1): how much of the shorter text is contained in the other. */
export function similarity(a: string, b: string): number {
  const A = new Set(contentWords(a));
  const B = new Set(contentWords(b));
  if (A.size < 3 || B.size < 3) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.min(A.size, B.size);
}

export const DUPLICATE_THRESHOLD = 0.85;
export const isDuplicate = (a: string, b: string) => similarity(a, b) >= DUPLICATE_THRESHOLD;

/** Things a text forbids: the items of "Never: a; b", "no a, b or c", "without a". Each item is a list of content words. */
export function forbiddenTerms(text: string): string[][] {
  const out: string[][] = [];
  const re = /\b(?:never|no|without|must not|do not|does not|don't|doesn't)\b[:\s]+([^.;\n]+)/gi;
  for (const m of text.matchAll(re)) {
    // What follows "except" is an exception: the terms it names are no longer prohibited.
    const split = m[1]!.split(/(?:,\s*)?\b(?:except|apart from|other than|unless|with one exception)\b/i);
    const excepted = new Set(contentWords(split.slice(1).join(" ")));
    for (const chunk of split[0]!.split(/,|\bor\b|\band\b|\/|;/i)) {
      const cw = contentWords(chunk).slice(0, 3);
      if (cw.length && !cw.some((w) => excepted.has(w))) out.push(cw);
    }
  }
  return out;
}

/** True if the text mentions all the words of `term` close together and not right after a negator. */
export function affirms(text: string, term: string[]): boolean {
  const tokens = words(text).map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== term[0]) continue;
    const window = tokens.slice(i, i + 6);
    if (!term.every((w) => window.includes(w))) continue;
    const before = tokens.slice(Math.max(0, i - 4), i);
    if (before.some((w) => NEGATORS.has(w))) continue;
    return true;
  }
  return false;
}

export interface TextRef {
  id: string;
  text: string;
}

export interface Conflict {
  /** The stronger instruction (the one that wins on priority). */
  higher: string;
  lower: string;
  term: string;
  message: string;
}

const GENERIC = new Set(["visible", "shown", "other", "different", "exaggerated", "directly", "additional", "extra", "unwanted", "same"]);
const sentences = (t: string) => t.split(/(?<=[.!?;])\s+|\n+/).map((x) => x.trim()).filter(Boolean);

/** Number of content words two sentences share, not counting the term itself. */
function sharedContext(a: string, b: string, term: string[]): number {
  const A = new Set(contentWords(a));
  return new Set(contentWords(b).filter((w) => A.has(w) && !term.includes(w))).size;
}

/**
 * A higher-priority text forbids something that a lower-priority text asks for ("no guardrail" vs "a guardrail
 * along the edge"), or says "always X" where the lower one says "never X". Deliberately conservative: it works
 * sentence by sentence and reports a conflict only if both sentences are about the same thing (they share at
 * least two more content words besides the term), so "no logos on the car" does not clash with "the brand logo
 * is added in the sky". Negated mentions are never conflicts.
 */
export function findConflicts(higher: TextRef, lower: TextRef): Conflict[] {
  const out: Conflict[] = [];
  const seen = new Set<string>();
  for (const hs of sentences(higher.text)) {
    for (const term of forbiddenTerms(hs)) {
      if (term.length === 1 && (term[0]!.length < 4 || GENERIC.has(term[0]!))) continue;
      for (const ls of sentences(lower.text)) {
        if (!affirms(ls, term) || sharedContext(hs, ls, term) < 3) continue;
        const message = `"${higher.id}" forbids "${term.join(" ")}" but "${lower.id}" asks for it ("${ls.slice(0, 100)}").`;
        if (seen.has(message)) continue;
        seen.add(message);
        out.push({ higher: higher.id, lower: lower.id, term: term.join(" "), message });
      }
    }
    for (const m of hs.matchAll(/\balways\b\s+([^.;\n]+)/gi)) {
      const cw = contentWords(m[1]!).slice(0, 4);
      if (cw.length < 2) continue;
      for (const ls of sentences(lower.text)) {
        for (const neg of forbiddenTerms(ls)) {
          if (neg.length >= 2 && neg.every((w) => cw.includes(w))) {
            const message = `"${higher.id}" says always "${cw.join(" ")}" but "${lower.id}" says never ("${ls.slice(0, 100)}").`;
            if (!seen.has(message)) {
              seen.add(message);
              out.push({ higher: higher.id, lower: lower.id, term: neg.join(" "), message });
            }
          }
        }
      }
    }
  }
  return out;
}

/** Heuristic: text that looks Italian (used to flag prompt-bound sections written in the wrong language). */
export function looksItalian(text: string): boolean {
  const it = new Set(["il", "lo", "la", "gli", "le", "di", "che", "con", "per", "una", "uno", "sono", "del", "della", "nel", "nella", "sempre", "mai", "non", "borsa", "auto", "donna", "scena"]);
  const w = words(text);
  if (w.length < 6) return false;
  return w.filter((x) => it.has(x)).length / w.length > 0.12;
}
