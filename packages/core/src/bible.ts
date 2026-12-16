import type { Element, Project } from "./domain/types.js";

/**
 * Project bible: a markdown file that is readable and can also be edited by hand
 * (data/projects/<folder>/bible.md). It holds all the decisions of the project.
 * The block between the auto markers is regenerated from the database on every read:
 * settings, elements mentioned in the shot list and reference assets always stay aligned.
 * The free sections (## Title) are written by Claude or the user and are never touched.
 */

export const BIBLE_FILE = "bible.md";

export const BIBLE_SECTIONS = [
  "Concept and tone",
  "Characters and elements",
  "Visual style",
  "Brand",
  "Audio and music",
  "Models and settings",
  "Rules and prohibitions",
  "Decisions",
] as const;

const AUTO_START = "<!-- auto:start (generated from the database, do not edit by hand) -->";
const AUTO_END = "<!-- auto:end -->";

export interface BibleAutoData {
  project: Project;
  totalDurationS: number;
  sceneCount: number;
  spentUsd: number;
  elements: Element[];
  referenceAssets: Array<{ id: string; name: string; kind: string; description: string; tags: string[] }>;
}

export function renderAutoBlock(d: BibleAutoData): string {
  const p = d.project;
  const lines = [
    AUTO_START,
    "## Settings",
    `- Project: ${p.name} (id \`${p.id}\`)`,
    `- Format: ${p.aspectRatio}`,
    `- Planned duration: ${d.totalDurationS} s in ${d.sceneCount} scenes`,
    `- Budget: ${p.budgetUsd === null ? "no cap" : `$${p.budgetUsd.toFixed(2)}`} · spent: $${d.spentUsd.toFixed(2)}`,
    `- Style note (added to every prompt): ${p.styleNote || "(none)"}`,
    "",
    "### Brief",
    p.brief || "(empty)",
    "",
    "### Location geography",
    p.geography || "(not defined: set it with update_project)",
    "",
    "### Fixed rules (checked in every review)",
    ...(p.invariants?.length ? p.invariants.map((r) => `- ${r}`) : ["(none: set them with update_project)"]),
    "",
    "### Elements mentioned in the shot list",
    ...(d.elements.length
      ? d.elements.map((e) => `- **@${e.handle}** (${e.kind}, ${e.images.length} images): ${e.description}`)
      : ["(none)"]),
    "",
    "### Uploaded assets",
    ...(d.referenceAssets.length
      ? d.referenceAssets.map((a) => `- ${a.name} (${a.kind}, \`${a.id}\`)${a.tags.length ? ` [${a.tags.join(", ")}]` : ""}${a.description ? `: ${a.description}` : ""}`)
      : ["(none)"]),
    AUTO_END,
  ];
  return lines.join("\n");
}

export function defaultBible(project: Project): string {
  return [
    `# Bible: ${project.name}`,
    "",
    AUTO_START,
    AUTO_END,
    "",
    ...BIBLE_SECTIONS.flatMap((s) => [`## ${s}`, "", "(to be filled in)", ""]),
  ].join("\n");
}

/** Replaces (or inserts after the title) the automatic block. */
export function syncAutoBlock(md: string, auto: string): string {
  const start = md.indexOf(AUTO_START);
  const end = md.indexOf(AUTO_END);
  if (start !== -1 && end > start) return md.slice(0, start) + auto + md.slice(end + AUTO_END.length);
  const nl = md.indexOf("\n");
  return nl === -1 ? `${md}\n\n${auto}\n` : `${md.slice(0, nl + 1)}\n${auto}\n${md.slice(nl + 1)}`;
}

interface Span {
  title: string;
  start: number; // start of the "## title" line
  bodyStart: number;
  end: number;
}

function sections(md: string): Span[] {
  const autoStart = md.indexOf(AUTO_START);
  const autoEnd = md.indexOf(AUTO_END);
  const out: Span[] = [];
  const re = /^## (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    if (autoStart !== -1 && m.index > autoStart && m.index < autoEnd) continue; // ignore the titles inside the auto block
    out.push({ title: m[1]!.trim(), start: m.index, bodyStart: m.index + m[0].length, end: md.length });
  }
  for (let i = 0; i < out.length - 1; i++) out[i]!.end = out[i + 1]!.start;
  // a section that precedes the auto block ends where the block begins
  for (const s of out) if (autoStart !== -1 && s.start < autoStart && s.end > autoStart) s.end = autoStart;
  return out;
}

const norm = (s: string) => s.trim().toLowerCase();

export function listSections(md: string): string[] {
  return sections(md).map((s) => s.title);
}

export function getSection(md: string, title: string): string | null {
  const s = sections(md).find((x) => norm(x.title) === norm(title));
  return s ? md.slice(s.bodyStart, s.end).trim() : null;
}

/** Writes a free section: replace overwrites it, append adds at the end. If it is missing, it is created at the bottom. */
export function setSection(md: string, title: string, content: string, mode: "replace" | "append" = "replace"): string {
  const s = sections(md).find((x) => norm(x.title) === norm(title));
  const body = content.trim();
  if (!s) return `${md.replace(/\s*$/, "")}\n\n## ${title.trim()}\n\n${body}\n`;
  const old = md.slice(s.bodyStart, s.end).trim();
  const keepOld = mode === "append" && old && old !== "(to be filled in)";
  const next = keepOld ? `${old}\n${body}` : body;
  return `${md.slice(0, s.bodyStart)}\n\n${next}\n\n${md.slice(s.end).replace(/^\s*/, "")}`.replace(/\n{3,}/g, "\n\n");
}
