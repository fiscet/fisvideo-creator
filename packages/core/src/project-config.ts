import * as z from "zod/v4";
import type { Project, ProjectConfig, Scene } from "./domain/types.js";
import { StudioError } from "./errors.js";

/**
 * PROJECT_CONFIG: the structured settings the code reads. Aspect ratio, budget and per-scene cap stay in
 * their columns of `projects` (single source of truth); `config_json` holds only what has no column.
 * `promptSources` is the map that tells the prompt compiler which sections of the three Markdown documents
 * are prompt-bound, and for which scenes. The documents themselves stay plain prose, untouched.
 */
export const PromptSourceSchema = z.object({
  id: z.string().min(1).describe("Stable name shown in the compiled-prompt trace"),
  doc: z.enum(["bible", "scenes", "generation_rules"]),
  heading: z.string().min(1).describe("Title of the section to read (case, numbering and punctuation are ignored)"),
  take: z.enum(["items", "quotes", "text"]).default("items").describe("items = list items; quotes = sentences in double quotes; text = the whole section"),
  stages: z.array(z.enum(["keyframe", "clip"])).min(1).default(["keyframe"]),
  level: z.number().int().min(1).max(5).default(1).describe("1 project rules, 2 scene, 3 model/technical, 4 style, 5 user"),
  fundamental: z.boolean().optional().describe("Never dropped to fit the length limit. Default: true for levels 1-2"),
  scope: z.array(z.string()).optional().describe("Only for scenes with one of these tags (a scene without tags follows useGeography)"),
  elements: z.array(z.string()).optional().describe("Only if one of these @handles is in the scene"),
  elementKinds: z.array(z.enum(["character", "prop", "environment", "voice", "style"])).optional(),
  shotTypes: z.array(z.string()).optional(),
  models: z.array(z.string()).optional().describe("Only for model ids starting with one of these"),
  placement: z.enum(["afterBase", "end"]).default("end"),
});
export type PromptSource = z.infer<typeof PromptSourceSchema>;

export const ProjectConfigSchema = z.object({
  docsVersion: z.literal(2).optional(),
  defaultImageModel: z.string().optional(),
  defaultVideoModel: z.string().optional(),
  defaultResolution: z.string().optional(),
  clipPromptMaxChars: z.number().int().min(200).max(20000).optional(),
  promptSources: z.array(PromptSourceSchema).optional(),
  checkSources: z.array(PromptSourceSchema).optional().describe("Sections of the documents the quality judges read as rules, with the same selectors as promptSources (stages: keyframe, clip; a cut is judged as clip)"),
});
export type ProjectConfigInput = z.input<typeof ProjectConfigSchema>;
export type ProjectConfigFull = ProjectConfig & { promptSources?: PromptSource[]; checkSources?: PromptSource[] };

export function parseProjectConfig(raw: unknown): ProjectConfigFull {
  const parsed = ProjectConfigSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError("invalid_input", `Invalid project config: ${z.prettifyError(parsed.error)}`);
  for (const key of ["promptSources", "checkSources"] as const) {
    const ids = new Set<string>();
    for (const s of parsed.data[key] ?? []) {
      if (ids.has(s.id)) throw new StudioError("invalid_input", `Invalid project config: duplicate ${key} id "${s.id}"`);
      ids.add(s.id);
    }
  }
  return parsed.data;
}

/** The structured view of a project: stored columns plus config, plus what is derived from the scenes. */
export interface ProjectConfigView {
  projectId: string;
  aspectRatio: string;
  budgetUsd: number | null;
  maxCostPerSceneUsd: number | null;
  /** Derived: sum of the scene durations. Not stored. */
  targetDurationS: number;
  /** Derived: number of scenes. Not stored. */
  sceneCount: number;
  docsVersion: 1 | 2;
  defaultImageModel: string | null;
  defaultVideoModel: string | null;
  defaultResolution: string | null;
  clipPromptMaxChars: number | null;
  promptSources: PromptSource[];
  checkSources: PromptSource[];
}

export function configView(project: Project, scenes: Pick<Scene, "durationS">[]): ProjectConfigView {
  const c = project.config as ProjectConfigFull;
  return {
    projectId: project.id,
    aspectRatio: project.aspectRatio,
    budgetUsd: project.budgetUsd,
    maxCostPerSceneUsd: project.sceneBudgetUsd,
    targetDurationS: scenes.reduce((n, s) => n + s.durationS, 0),
    sceneCount: scenes.length,
    docsVersion: c.docsVersion === 2 ? 2 : 1,
    defaultImageModel: c.defaultImageModel ?? null,
    defaultVideoModel: c.defaultVideoModel ?? null,
    defaultResolution: c.defaultResolution ?? null,
    clipPromptMaxChars: c.clipPromptMaxChars ?? null,
    promptSources: c.promptSources ?? [],
    checkSources: c.checkSources ?? [],
  };
}
