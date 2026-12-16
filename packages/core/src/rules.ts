import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { Element, ElementKind, Project, Scene, ShotType } from "./domain/types.js";
import { StudioError } from "./errors.js";

/**
 * House rules: checks that apply to EVERY video, in config/rules.json.
 * Each rule is a sentence that can be verified by eye; the judges answer each one (ok / not ok)
 * and a violated rule fails the shot. The `when` conditions decide where it applies.
 */
export type RuleTarget = "keyframe" | "clip" | "cut";

const SHOT_TYPES = ["product", "character", "vehicle", "action", "landscape", "packshot", "other"] as const;
const ELEMENT_KINDS = ["character", "prop", "environment", "voice", "style"] as const;

const HouseRuleSchema = z.object({
  id: z.string(),
  check: z.string().min(10),
  when: z
    .object({
      targets: z.array(z.enum(["keyframe", "clip", "cut"])).optional(),
      shotTypes: z.array(z.enum(SHOT_TYPES)).optional(),
      /** At least one element of this kind mentioned in the scene. */
      elementKinds: z.array(z.enum(ELEMENT_KINDS)).optional(),
      /** At least one of these words in the scene texts (lowercase, whole word). */
      keywords: z.array(z.string()).optional(),
      /** Only if the scene has its blocking filled in. */
      hasBlocking: z.boolean().optional(),
    })
    .default({}),
});
export type HouseRule = z.infer<typeof HouseRuleSchema>;

const RulesFileSchema = z.object({ rules: z.array(HouseRuleSchema) });

export function loadHouseRules(path: string): HouseRule[] {
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new StudioError("invalid_input", `config/rules.json is not readable: ${(e as Error).message}`);
  }
  const parsed = RulesFileSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError("invalid_input", `config/rules.json is not valid: ${z.prettifyError(parsed.error)}`);
  const ids = new Set<string>();
  for (const r of parsed.data.rules) {
    if (ids.has(r.id)) throw new StudioError("invalid_input", `config/rules.json: duplicate id "${r.id}"`);
    ids.add(r.id);
  }
  return parsed.data.rules;
}

function sceneText(scene: Scene): string {
  return [scene.title, scene.visualPrompt, scene.motionPrompt, scene.actionStart, scene.actionEnd, scene.camera]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function applies(rule: HouseRule, scene: Scene, elements: Element[], target: RuleTarget): boolean {
  const w = rule.when;
  if (w.targets && !w.targets.includes(target)) return false;
  if (w.shotTypes && !w.shotTypes.includes(scene.shotType as ShotType)) {
    // shotTypes and keywords are alternatives: either one is enough.
    if (!w.keywords) return false;
  }
  if (w.keywords) {
    const text = sceneText(scene);
    const hit = w.keywords.some((k) => new RegExp(`\\b${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text));
    const typeHit = w.shotTypes?.includes(scene.shotType as ShotType) ?? false;
    if (!hit && !typeHit) return false;
  }
  if (w.elementKinds && !elements.some((e) => w.elementKinds!.includes(e.kind as ElementKind))) return false;
  if (w.hasBlocking && !scene.blocking) return false;
  return true;
}

/** Positive rules that go into the prompt: rules of the mentioned elements and the project's fixed rules. */
export function promptRules(project: Pick<Project, "invariants">, elements: Element[]): string[] {
  const fromElements = elements.flatMap((e) => (e.rules ?? []).map((r) => `@${e.handle}: ${r}`));
  return dedupe([...fromElements, ...(project.invariants ?? [])]);
}

/** Every mandatory check for the judge: applicable house rules, element rules, project rules. */
export function checkRules(house: HouseRule[], project: Pick<Project, "invariants">, scene: Scene, elements: Element[], target: RuleTarget): string[] {
  const fromHouse = house.filter((r) => applies(r, scene, elements, target)).map((r) => r.check);
  return dedupe([...fromHouse, ...promptRules(project, elements)]);
}

function dedupe(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map((s) => s.trim()).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
}
