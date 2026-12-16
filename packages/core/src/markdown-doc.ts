/**
 * Minimal Markdown structure reader for the project documents (bible.md, scenes.md, generation_rules.md).
 * It does not interpret the prose: it only splits it into sections by heading, so the prompt compiler can
 * pick sections deterministically by title. The documents stay plain Markdown, written by hand.
 */

export interface MdSection {
  /** Heading level (1-6). */
  level: number;
  /** Heading text as written ("4. Coastal road: geography and spatial continuity"). */
  title: string;
  /** Normalized title: lowercase, without the leading number or "S7." marker and without punctuation. */
  key: string;
  /** Own text, up to the next heading of any level. */
  body: string;
  /** Titles of the parent headings, outermost first. */
  path: string[];
  /** 1-based line of the heading. */
  line: number;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/^\s*(\d+(\.\d+)*[.)]?|s\d+[.:)]?)\s+/, "")
    .replace(/[^\p{L}\p{N}@ ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseSections(md: string): MdSection[] {
  const lines = md.split("\n");
  const out: MdSection[] = [];
  const stack: { level: number; title: string }[] = [];
  let fence = false;
  let current: { section: MdSection; text: string[] } | null = null;
  const flush = () => {
    if (current) current.section.body = current.text.join("\n").trim();
  };
  lines.forEach((raw, i) => {
    if (/^\s*```/.test(raw)) fence = !fence;
    const m = !fence ? HEADING.exec(raw) : null;
    if (m) {
      flush();
      const level = m[1]!.length;
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
      const section: MdSection = { level, title: m[2]!.trim(), key: normalizeTitle(m[2]!), body: "", path: stack.map((s) => s.title), line: i + 1 };
      stack.push({ level, title: section.title });
      out.push(section);
      current = { section, text: [] };
    } else if (current) current.text.push(raw);
  });
  flush();
  return out;
}

/** Sections whose normalized title equals (or, with `prefix`, starts with) the wanted one. */
export function findSections(sections: MdSection[], title: string, prefix = false): MdSection[] {
  const key = normalizeTitle(title);
  return sections.filter((s) => (prefix ? s.key.startsWith(key) : s.key === key));
}

/** Text of a section including its sub-sections (until a heading of the same or higher level). */
export function sectionWithChildren(sections: MdSection[], target: MdSection): string {
  const i = sections.indexOf(target);
  const parts = [target.body];
  for (let j = i + 1; j < sections.length && sections[j]!.level > target.level; j++) parts.push(sections[j]!.body);
  return parts.filter(Boolean).join("\n").trim();
}

/** List items (bullets or numbered) of a text, with their continuation lines joined. Checklist boxes are removed. */
export function listItems(text: string): string[] {
  const items: string[] = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\]\s+)?(.*\S)\s*$/.exec(raw);
    if (m) items.push(m[1]!.trim());
    else if (items.length && /^\s{2,}\S/.test(raw)) items[items.length - 1] += ` ${raw.trim()}`;
  }
  return items;
}

/** Text between straight or curly double quotes, e.g. the literal sentence a rule asks to append. */
export function quotedStrings(text: string): string[] {
  return [...text.matchAll(/["“]([^"”\n]{8,300})["”]/g)].map((m) => m[1]!.trim().replace(/[.]$/, ""));
}

export function plain(s: string): string {
  return s.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
}
