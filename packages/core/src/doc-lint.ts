import type { Element, Project, Scene } from "./domain/types.js";
import { listItems, plain, sectionWithChildren, type MdSection } from "./markdown-doc.js";
import { DOC_FILES, DOC_KINDS, unitsOfSource, type ProjectDocs } from "./project-docs.js";
import { findConflicts, isDuplicate, looksItalian } from "./text-analysis.js";
import type { ProjectConfigFull } from "./project-config.js";

/**
 * Lint of the three documents against each other and against the structured data (database, config).
 * It reports; it never rewrites. Deterministic.
 */
export interface DocIssue {
  severity: "error" | "warning" | "info";
  code: string;
  doc?: string;
  message: string;
}

interface Item {
  doc: string;
  where: string;
  text: string;
}

function docItems(docs: ProjectDocs): Item[] {
  const out: Item[] = [];
  for (const kind of DOC_KINDS) {
    const d = docs[kind];
    for (const s of d.sections) for (const text of listItems(s.body)) if (text.split(/\s+/).length >= 5) out.push({ doc: DOC_FILES[kind], where: s.title, text: plain(text) });
  }
  return out;
}

const sceneNumber = (s: MdSection) => /^S(\d+)\b/i.exec(s.title)?.[1];

export interface LintInput {
  project: Project;
  scenes: Scene[];
  elements: Element[];
  docs: ProjectDocs;
  /** Effective soft limit of the clip prompt, to compare with what the documents say. */
  clipLimit: number;
}

export function lintDocs(input: LintInput): DocIssue[] {
  const { project, scenes, elements, docs } = input;
  const cfg = project.config as ProjectConfigFull;
  const issues: DocIssue[] = [];
  const add = (i: DocIssue) => issues.push(i);

  for (const kind of DOC_KINDS) {
    if (docs[kind].origin === "missing") add({ severity: kind === "scenes" ? "warning" : "error", code: "doc_missing", doc: DOC_FILES[kind], message: `${DOC_FILES[kind]} does not exist for this project.` });
  }
  if (docs.generation_rules.origin === "shared") add({ severity: "info", code: "rules_shared", doc: DOC_FILES.generation_rules, message: "Using the shared generation_rules.md from config/ (the project has no file of its own)." });

  // Prompt-bound sources must exist, and must be English (the models are prompted in English).
  for (const src of cfg.promptSources ?? []) {
    const { units, missing } = unitsOfSource(src, docs);
    if (missing) add({ severity: "error", code: "source_missing", doc: DOC_FILES[src.doc], message: `promptSources "${src.id}": section "${src.heading}" not found.` });
    else if (!units.length) add({ severity: "warning", code: "source_empty", doc: DOC_FILES[src.doc], message: `promptSources "${src.id}": section "${src.heading}" yields nothing with take=${src.take}.` });
    if (units.some((u) => looksItalian(u.text))) add({ severity: "warning", code: "source_language", doc: DOC_FILES[src.doc], message: `promptSources "${src.id}" is prompt-bound but looks Italian: prompts to the models should be in English.` });
  }

  // Scenes document against the shot list.
  if (docs.scenes.origin !== "missing") {
    const nums = new Set(docs.scenes.sections.map(sceneNumber).filter((n): n is string => Boolean(n)).map(Number));
    for (const s of scenes) if (!nums.has(s.position)) add({ severity: "warning", code: "scene_undocumented", doc: DOC_FILES.scenes, message: `Scene ${s.position} ("${s.title}") exists in the shot list but has no S${s.position} section in scenes.md.` });
    for (const n of nums) if (!scenes.some((s) => s.position === n)) add({ severity: "warning", code: "scene_orphan", doc: DOC_FILES.scenes, message: `scenes.md describes S${n}, which is not in the shot list.` });
    const total = scenes.reduce((n, s) => n + s.durationS, 0);
    const stated = /(\d+)\s*scenes?/i.exec(docs.scenes.markdown);
    if (stated && Number(stated[1]) !== scenes.length) add({ severity: "warning", code: "scene_count", doc: DOC_FILES.scenes, message: `scenes.md says ${stated[1]} scenes, the shot list has ${scenes.length} (${total} s).` });
  }

  // Duplicated instructions across the documents, and documents repeating structured data.
  const items = docItems(docs);
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      if (a.doc === b.doc || !isDuplicate(a.text, b.text)) continue;
      const key = `${a.doc}|${b.doc}|${a.text.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      add({ severity: "info", code: "duplicate_across_docs", message: `Same instruction in ${a.doc} ("${a.where}") and ${b.doc} ("${b.where}"): "${a.text.slice(0, 90)}${a.text.length > 90 ? "…" : ""}". Keep it in one place.` });
    }
  }
  const structured = [
    ...project.invariants.map((t) => ({ where: "project fixed rules (database)", text: t })),
    ...elements.flatMap((e) => e.rules.map((t) => ({ where: `@${e.handle} rules (database)`, text: t }))),
  ];
  const dbSeen = new Set<string>();
  for (const it of items) {
    const twin = structured.find((s) => isDuplicate(it.text, s.text));
    if (!twin || dbSeen.has(twin.text)) continue;
    dbSeen.add(twin.text);
    add({ severity: "info", code: "duplicate_of_database", message: `${it.doc} ("${it.where}") repeats ${twin.where}: "${twin.text.slice(0, 90)}…". Two copies can drift apart: decide which one is the source.` });
  }

  // Values the code owns, written in prose.
  const all = DOC_KINDS.map((k) => ({ k, md: docs[k].markdown }));
  for (const { k, md } of all) {
    for (const m of md.matchAll(/\$\s?(\d+(?:\.\d+)?)[^.\n]*?\b(per scene|per-scene)\b|\b(per scene|per-scene)\b[^.\n]*?\$\s?(\d+(?:\.\d+)?)/gi)) {
      const amount = Number(m[1] ?? m[4]);
      if (project.sceneBudgetUsd !== amount) add({ severity: "warning", code: "config_drift", doc: DOC_FILES[k], message: `${DOC_FILES[k]} states a per-scene cost of $${amount}, but the project config has ${project.sceneBudgetUsd === null ? "no per-scene cap" : `$${project.sceneBudgetUsd}`}. The config is the source: only the user can set the cap (update_project with userApproval).` });
    }
    for (const m of md.matchAll(/\$\s?(\d+(?:\.\d+)?)\b[^.\n]*?\bbudget\b|\bbudget\b[^.\n]*?\$\s?(\d+(?:\.\d+)?)/gi)) {
      const amount = Number(m[1] ?? m[2]);
      if (project.budgetUsd !== amount && !/per scene|per-scene/i.test(m[0])) add({ severity: "warning", code: "config_drift", doc: DOC_FILES[k], message: `${DOC_FILES[k]} states a budget of $${amount}, the project config has ${project.budgetUsd === null ? "none" : `$${project.budgetUsd}`}.` });
      else add({ severity: "info", code: "config_duplicated", doc: DOC_FILES[k], message: `${DOC_FILES[k]} repeats the budget ($${amount}), which already lives in the project config: it can be removed from the text.` });
    }
    for (const m of md.matchAll(/(\d[\d,.]*)\s*characters/gi)) {
      const n = Number(m[1]!.replace(/[,.]/g, ""));
      if (n >= 300 && n !== input.clipLimit) add({ severity: "warning", code: "limit_drift", doc: DOC_FILES[k], message: `${DOC_FILES[k]} mentions a ${n}-character prompt limit, but the limit in force is ${input.clipLimit} (clipPromptMaxChars in the project config, else CLIP_PROMPT_MAX).` });
    }
  }

  // Conflicts: the Bible's prohibitions against what the scenes ask for.
  const bibleItems = items.filter((i) => i.doc === DOC_FILES.bible);
  const sceneTexts = scenes.map((s) => ({ id: `scene ${s.position} (shot list)`, text: [s.visualPrompt, s.motionPrompt, s.camera, s.actionStart, s.actionEnd].join(" ") }));
  const sceneDocBlocks = docs.scenes.sections
    .filter((s) => sceneNumber(s))
    .map((s) => ({ id: `scenes.md ${s.title.split(/\s/)[0]}`, text: plain(sectionWithChildren(docs.scenes.sections, s)) }));
  const found = new Set<string>();
  for (const b of bibleItems) {
    for (const s of [...sceneTexts, ...sceneDocBlocks]) {
      for (const c of findConflicts({ id: `bible "${b.where}"`, text: b.text }, s)) {
        if (found.has(c.message)) continue;
        found.add(c.message);
        add({ severity: "warning", code: "conflict", message: `${c.message} (term: "${c.term}")` });
      }
    }
  }
  return issues;
}
