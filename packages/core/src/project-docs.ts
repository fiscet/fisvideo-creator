import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Element, Scene } from "./domain/types.js";
import { findSections, listItems, parseSections, plain, quotedStrings, sectionWithChildren, type MdSection } from "./markdown-doc.js";
import type { PromptSource } from "./project-config.js";

/**
 * The three documents of a project:
 *  - bible.md             identity and permanent rules of the project
 *  - scenes.md            the shot list, scene by scene (specific instructions only)
 *  - generation_rules.md  how the generation engine works (project file, or the shared one in config/)
 * They are written by hand and stay plain Markdown. Which of their sections are sent to the models is
 * decided by `promptSources` in the project config, never by reading the prose.
 */
export type DocKind = "bible" | "scenes" | "generation_rules";
export const DOC_KINDS: DocKind[] = ["bible", "scenes", "generation_rules"];
export const DOC_FILES: Record<DocKind, string> = { bible: "bible.md", scenes: "scenes.md", generation_rules: "generation_rules.md" };
export const SHARED_RULES_FILE = "generation_rules.md";

export interface LoadedDoc {
  kind: DocKind;
  /** Where the text was read from: the project folder, the shared config/ file, or nowhere. */
  origin: "project" | "shared" | "missing";
  path: string | null;
  markdown: string;
  sections: MdSection[];
}

export type ProjectDocs = Record<DocKind, LoadedDoc>;

export function loadDocs(projectDir: string, sharedRulesPath: string): ProjectDocs {
  const read = (kind: DocKind): LoadedDoc => {
    const own = join(projectDir, DOC_FILES[kind]);
    const candidates: [string, LoadedDoc["origin"]][] = [[own, "project"]];
    if (kind === "generation_rules") candidates.push([sharedRulesPath, "shared"]);
    for (const [path, origin] of candidates) {
      if (existsSync(path)) {
        const markdown = readFileSync(path, "utf8");
        return { kind, origin, path, markdown, sections: parseSections(markdown) };
      }
    }
    return { kind, origin: "missing", path: null, markdown: "", sections: [] };
  };
  return { bible: read("bible"), scenes: read("scenes"), generation_rules: read("generation_rules") };
}

// ───────────────────────── Selection of prompt-bound units ─────────────────────────

export interface SelectionContext {
  stage: "keyframe" | "clip";
  scene: Pick<Scene, "tags" | "useGeography" | "shotType">;
  elements: Pick<Element, "handle" | "kind">[];
  modelId: string;
}

/** A piece of a document chosen to enter the prompt. */
export interface DocUnit {
  /** promptSources id plus index: stable across runs. */
  id: string;
  sourceId: string;
  doc: DocKind;
  heading: string;
  text: string;
  level: number;
  fundamental: boolean;
  placement: "afterBase" | "end";
}

export interface SourceReport {
  sourceId: string;
  /** Why the source was left out for this generation (absent = selected). */
  skipped?: string;
}

export function sourceApplies(src: PromptSource, ctx: SelectionContext): string | null {
  if (!src.stages.includes(ctx.stage)) return `stage ${ctx.stage} not targeted`;
  if (src.scope?.length) {
    const tags = ctx.scene.tags ?? [];
    const ok = tags.length ? src.scope.some((t) => tags.includes(t)) : ctx.scene.useGeography;
    if (!ok) return `scene scope does not include ${src.scope.join("/")}`;
  }
  if (src.elements?.length && !ctx.elements.some((e) => src.elements!.includes(e.handle))) return `none of ${src.elements.map((h) => "@" + h).join(", ")} in the scene`;
  if (src.elementKinds?.length && !ctx.elements.some((e) => src.elementKinds!.includes(e.kind))) return `no ${src.elementKinds.join("/")} element in the scene`;
  if (src.shotTypes?.length && !src.shotTypes.includes(ctx.scene.shotType)) return `shot type ${ctx.scene.shotType} not targeted`;
  if (src.models?.length && !src.models.some((m) => ctx.modelId.startsWith(m))) return `model ${ctx.modelId} not targeted`;
  return null;
}

export function unitsOfSource(src: PromptSource, docs: ProjectDocs): { units: DocUnit[]; missing: boolean } {
  const doc = docs[src.doc];
  const matches = findSections(doc.sections, src.heading);
  const units: DocUnit[] = [];
  matches.forEach((section) => {
    const body = sectionWithChildren(doc.sections, section);
    const pieces = src.take === "items" ? listItems(body) : src.take === "quotes" ? quotedStrings(body) : body ? [body] : [];
    pieces.forEach((piece) => {
      units.push({
        id: `${src.id}#${units.length + 1}`,
        sourceId: src.id,
        doc: src.doc,
        heading: section.title,
        text: plain(piece),
        level: src.level,
        fundamental: src.fundamental ?? src.level <= 2,
        placement: src.placement,
      });
    });
  });
  return { units, missing: matches.length === 0 };
}

export function selectUnits(sources: PromptSource[], docs: ProjectDocs, ctx: SelectionContext) {
  const units: DocUnit[] = [];
  const report: SourceReport[] = [];
  const warnings: string[] = [];
  for (const src of sources) {
    const why = sourceApplies(src, ctx);
    if (why) {
      report.push({ sourceId: src.id, skipped: why });
      continue;
    }
    const r = unitsOfSource(src, docs);
    if (r.missing) warnings.push(`promptSources "${src.id}": section "${src.heading}" not found in ${DOC_FILES[src.doc]}${docs[src.doc].origin === "missing" ? " (file missing)" : ""}.`);
    else if (!r.units.length) warnings.push(`promptSources "${src.id}": section "${src.heading}" has nothing to take (${src.take}).`);
    units.push(...r.units);
    report.push({ sourceId: src.id });
  }
  return { units, report, warnings };
}

// ───────────────────────── Editing ─────────────────────────

/** Replaces or appends the own body of a section (by title); creates the section at the end if missing. */
export function writeSection(md: string, title: string, content: string, mode: "replace" | "append" = "replace", level = 2): string {
  const sections = parseSections(md);
  const found = findSections(sections, title)[0];
  const body = content.trim();
  if (!found) return `${md.replace(/\s*$/, "")}\n\n${"#".repeat(level)} ${title.trim()}\n\n${body}\n`;
  const lines = md.split("\n");
  const next = sections[sections.indexOf(found) + 1];
  const start = found.line; // first line after the heading (0-based index of heading is line-1)
  const end = next ? next.line - 1 : lines.length;
  const old = lines.slice(start, end).join("\n").trim();
  const text = mode === "append" && old ? `${old}\n${body}` : body;
  return [...lines.slice(0, start), "", text, "", ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
}

// ───────────────────────── Templates for new projects ─────────────────────────

export function bibleTemplate(name: string): string {
  return `# PROJECT BIBLE: ${name}

Identity and permanent rules of the project. Scene-by-scene instructions go in scenes.md; how the engine works goes in generation_rules.md; budgets, formats and default models live in the project config (do not write them here).

## 1. Project overview

### Creative concept

(story and goal)

### Tone

## 2. Visual direction

## 3. Characters and visual elements

(one "### @handle" section per element: look, prohibitions, what the models get wrong)

## 4. Locations, geography and spatial continuity

## 5. Permanent narrative and visual constraints

## 6. Brand identity

## 7. Audio direction
`;
}

export function scenesTemplate(name: string): string {
  return `# SCENE DIRECTION: ${name}

## General instructions

- Scenes contain only instructions specific to the scene: do not repeat descriptions of characters, props or locations already in bible.md.

## S1. (scene name)

**Narrative purpose:**

**Location:**

**Composition and camera:**

**Starting positions:**

**Action:**

**Continuity:**

**Audio:**
`;
}
