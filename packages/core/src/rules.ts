import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { Element, ElementKind, Project, Scene, ShotType } from "./domain/types.js";
import { StudioError } from "./errors.js";

/**
 * Regole di casa: controlli che valgono per OGNI video, in config/rules.json.
 * Ogni regola è una frase verificabile a vista; i giudici rispondono a ognuna (ok / non ok)
 * e una regola violata boccia l'inquadratura. Le condizioni `when` decidono dove si applica.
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
      /** Almeno un element di questo tipo citato nella scena. */
      elementKinds: z.array(z.enum(ELEMENT_KINDS)).optional(),
      /** Almeno una di queste parole nei testi della scena (minuscole, parola intera). */
      keywords: z.array(z.string()).optional(),
      /** Solo se la scena ha il blocking compilato. */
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
    throw new StudioError("invalid_input", `config/rules.json non leggibile: ${(e as Error).message}`);
  }
  const parsed = RulesFileSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError("invalid_input", `config/rules.json non valido: ${z.prettifyError(parsed.error)}`);
  const ids = new Set<string>();
  for (const r of parsed.data.rules) {
    if (ids.has(r.id)) throw new StudioError("invalid_input", `config/rules.json: id ripetuto "${r.id}"`);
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
    // shotTypes e keywords sono alternative: basta una delle due.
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

/** Regole positive che entrano nel prompt: regole degli element citati e regole fisse del progetto. */
export function promptRules(project: Pick<Project, "invariants">, elements: Element[]): string[] {
  const fromElements = elements.flatMap((e) => (e.rules ?? []).map((r) => `@${e.handle}: ${r}`));
  return dedupe([...fromElements, ...(project.invariants ?? [])]);
}

/** Tutti i controlli obbligatori per il giudice: regole di casa applicabili, regole degli element, regole del progetto. */
export function checkRules(house: HouseRule[], project: Pick<Project, "invariants">, scene: Scene, elements: Element[], target: RuleTarget): string[] {
  const fromHouse = house.filter((r) => applies(r, scene, elements, target)).map((r) => r.check);
  return dedupe([...fromHouse, ...promptRules(project, elements)]);
}

function dedupe(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map((s) => s.trim()).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
}
