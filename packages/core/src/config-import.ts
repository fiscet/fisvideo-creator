import * as z from "zod/v4";
import type { Project } from "./domain/types.js";
import { StudioError } from "./errors.js";

/**
 * project_config.json in the project folder: a hand-written summary of the structured settings. It is an
 * IMPORT into the database (the single source of truth), never read at run time. Derived values
 * (target duration, scene count) are checked against the shot list, not stored.
 */
export const ConfigFileSchema = z.object({
  project: z.string().optional(),
  format: z.string().optional(),
  target_duration: z.number().positive().optional(),
  scene_count: z.number().int().positive().optional(),
  budget_usd: z.number().positive().optional(),
  max_cost_per_scene: z.number().positive().optional(),
  default_image_model: z.string().optional(),
  default_video_model: z.string().optional(),
  default_resolution: z.string().optional(),
  clip_prompt_max_chars: z.number().int().optional(),
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export interface ConfigImportPlan {
  /** Columns of the project that change. */
  columns: Partial<Pick<Project, "aspectRatio" | "budgetUsd" | "sceneBudgetUsd">>;
  /** Keys merged into the structured config. */
  config: Record<string, unknown>;
  /** One line per value: what changes, what is already equal, what is only checked. */
  changes: string[];
  warnings: string[];
}

export interface ModelRef {
  id: string;
  kind: string;
}

/** "happywan" → the video model id: exact id first; else the image-to-video model whose id contains the name (and resolution). */
export function resolveModelAlias(alias: string, kind: "image" | "video", models: ModelRef[], preferred: string, resolution?: string): string {
  const flat = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "");
  const exact = models.find((m) => m.id === alias && m.kind === kind);
  if (exact) return exact.id;
  const a = flat(alias);
  let found = models.filter((m) => m.kind === kind && flat(m.id).includes(a));
  if (kind === "video") {
    const i2v = found.filter((m) => flat(m.id).includes("i2v"));
    if (i2v.length) found = i2v;
  }
  if (resolution) {
    const res = found.filter((m) => flat(m.id).includes(flat(resolution)));
    if (res.length) found = res;
  }
  if (found.length === 1) return found[0]!.id;
  const pref = found.find((m) => m.id === preferred);
  if (pref) return pref.id;
  throw new StudioError(
    "invalid_input",
    found.length ? `Model "${alias}" is ambiguous: ${found.map((m) => m.id).join(", ")}. Use the exact id.` : `No ${kind} model matches "${alias}".`,
  );
}

export function planConfigImport(
  raw: unknown,
  project: Project,
  scenes: { durationS: number }[],
  models: ModelRef[],
  defaults: { image: string; clip: string },
): ConfigImportPlan {
  const parsed = ConfigFileSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError("invalid_input", `project_config.json is not valid: ${z.prettifyError(parsed.error)}`);
  const f = parsed.data;
  const plan: ConfigImportPlan = { columns: {}, config: { docsVersion: 2 }, changes: [], warnings: [] };
  const show = (v: unknown) => (v === null || v === undefined ? "none" : String(v));
  const take = (label: string, now: unknown, next: unknown, apply: () => void) => {
    if (next === undefined) return;
    if (now === next) plan.changes.push(`${label}: ${show(next)} (already set)`);
    else {
      plan.changes.push(`${label}: ${show(now)} → ${show(next)}`);
      apply();
    }
  };
  take("aspectRatio", project.aspectRatio, f.format, () => (plan.columns.aspectRatio = f.format));
  take("budgetUsd", project.budgetUsd, f.budget_usd, () => (plan.columns.budgetUsd = f.budget_usd));
  take("maxCostPerSceneUsd", project.sceneBudgetUsd, f.max_cost_per_scene, () => (plan.columns.sceneBudgetUsd = f.max_cost_per_scene));
  const cfg = project.config as Record<string, unknown>;
  if (f.default_image_model) {
    const id = resolveModelAlias(f.default_image_model, "image", models, defaults.image, f.default_resolution);
    take("defaultImageModel", cfg.defaultImageModel, id, () => (plan.config.defaultImageModel = id));
  }
  if (f.default_video_model) {
    const id = resolveModelAlias(f.default_video_model, "video", models, defaults.clip, f.default_resolution);
    take("defaultVideoModel", cfg.defaultVideoModel, id, () => (plan.config.defaultVideoModel = id));
  }
  take("defaultResolution", cfg.defaultResolution, f.default_resolution, () => (plan.config.defaultResolution = f.default_resolution));
  take("clipPromptMaxChars", cfg.clipPromptMaxChars, f.clip_prompt_max_chars, () => (plan.config.clipPromptMaxChars = f.clip_prompt_max_chars));
  if (f.scene_count !== undefined && f.scene_count !== scenes.length) plan.warnings.push(`scene_count is ${f.scene_count} but the shot list has ${scenes.length} scenes (derived value: not stored).`);
  const total = scenes.reduce((n, s) => n + s.durationS, 0);
  if (f.target_duration !== undefined && Math.abs(f.target_duration - total) > 3) plan.warnings.push(`target_duration is ${f.target_duration} s but the scenes add up to ${total} s (derived value: not stored).`);
  return plan;
}
