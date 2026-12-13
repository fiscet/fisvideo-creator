import type { Element, Project } from "./domain/types.js";

/**
 * Bibbia di progetto: un file markdown leggibile e modificabile anche a mano
 * (data/progetti/<cartella>/bibbia.md). Contiene tutte le decisioni del progetto.
 * Il blocco tra i marcatori auto viene rigenerato dal database a ogni lettura:
 * impostazioni, elements citati nella scaletta e asset di riferimento restano sempre allineati.
 * Le sezioni libere (## Titolo) le scrive Claude o l'utente e non vengono mai toccate.
 */

export const BIBLE_FILE = "bibbia.md";

export const BIBLE_SECTIONS = [
  "Concept e tono",
  "Personaggi ed elements",
  "Stile visivo",
  "Brand",
  "Audio e musica",
  "Modelli e impostazioni",
  "Regole e divieti",
  "Decisioni",
] as const;

const AUTO_START = "<!-- auto:start (generato dal database, non modificare a mano) -->";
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
    "## Impostazioni",
    `- Progetto: ${p.name} (id \`${p.id}\`)`,
    `- Formato: ${p.aspectRatio}`,
    `- Durata prevista: ${d.totalDurationS} s in ${d.sceneCount} scene`,
    `- Budget: ${p.budgetUsd === null ? "nessun tetto" : `$${p.budgetUsd.toFixed(2)}`} · speso: $${d.spentUsd.toFixed(2)}`,
    `- Nota di stile (aggiunta a ogni prompt): ${p.styleNote || "(nessuna)"}`,
    "",
    "### Brief",
    p.brief || "(vuoto)",
    "",
    "### Geografia della location",
    p.geography || "(non definita: impostala con update_project)",
    "",
    "### Regole fisse (verificate in ogni controllo)",
    ...(p.invariants?.length ? p.invariants.map((r) => `- ${r}`) : ["(nessuna: impostale con update_project)"]),
    "",
    "### Elements citati nella scaletta",
    ...(d.elements.length
      ? d.elements.map((e) => `- **@${e.handle}** (${e.kind}, ${e.images.length} immagini): ${e.description}`)
      : ["(nessuno)"]),
    "",
    "### Asset caricati",
    ...(d.referenceAssets.length
      ? d.referenceAssets.map((a) => `- ${a.name} (${a.kind}, \`${a.id}\`)${a.tags.length ? ` [${a.tags.join(", ")}]` : ""}${a.description ? `: ${a.description}` : ""}`)
      : ["(nessuno)"]),
    AUTO_END,
  ];
  return lines.join("\n");
}

export function defaultBible(project: Project): string {
  return [
    `# Bibbia: ${project.name}`,
    "",
    AUTO_START,
    AUTO_END,
    "",
    ...BIBLE_SECTIONS.flatMap((s) => [`## ${s}`, "", "(da compilare)", ""]),
  ].join("\n");
}

/** Sostituisce (o inserisce dopo il titolo) il blocco automatico. */
export function syncAutoBlock(md: string, auto: string): string {
  const start = md.indexOf(AUTO_START);
  const end = md.indexOf(AUTO_END);
  if (start !== -1 && end > start) return md.slice(0, start) + auto + md.slice(end + AUTO_END.length);
  const nl = md.indexOf("\n");
  return nl === -1 ? `${md}\n\n${auto}\n` : `${md.slice(0, nl + 1)}\n${auto}\n${md.slice(nl + 1)}`;
}

interface Span {
  title: string;
  start: number; // inizio della riga "## titolo"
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
    if (autoStart !== -1 && m.index > autoStart && m.index < autoEnd) continue; // ignora i titoli del blocco auto
    out.push({ title: m[1]!.trim(), start: m.index, bodyStart: m.index + m[0].length, end: md.length });
  }
  for (let i = 0; i < out.length - 1; i++) out[i]!.end = out[i + 1]!.start;
  // una sezione che precede il blocco auto finisce dove inizia il blocco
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

/** Scrive una sezione libera: replace la sostituisce, append aggiunge in coda. Se manca, la crea in fondo. */
export function setSection(md: string, title: string, content: string, mode: "replace" | "append" = "replace"): string {
  const s = sections(md).find((x) => norm(x.title) === norm(title));
  const body = content.trim();
  if (!s) return `${md.replace(/\s*$/, "")}\n\n## ${title.trim()}\n\n${body}\n`;
  const old = md.slice(s.bodyStart, s.end).trim();
  const keepOld = mode === "append" && old && old !== "(da compilare)";
  const next = keepOld ? `${old}\n${body}` : body;
  return `${md.slice(0, s.bodyStart)}\n\n${next}\n\n${md.slice(s.end).replace(/^\s*/, "")}`.replace(/\n{3,}/g, "\n\n");
}
