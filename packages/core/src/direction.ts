import type { Blocking, BlockingEntry, ContinuityState, Project, Scene } from "./domain/types.js";

/**
 * Direction: continuity state between scenes, prompt compilation from the shot specification
 * and review of the shot list before spending. Pure functions, no database or providers.
 */

export interface StateChange {
  key: string;
  from: string | null;
  to: string;
}

export interface ShotState {
  /** State in the first frame (= final state of the previous scene). */
  start: ContinuityState;
  /** Stato nell'ultimo frame. */
  end: ContinuityState;
  /** Keys that change during the shot. */
  changes: StateChange[];
}

/** Computes the starting and final state of every scene, inheriting from the previous one. */
export function shotStates(scenes: Pick<Scene, "continuity">[]): ShotState[] {
  let carry: ContinuityState = {};
  return scenes.map((s) => {
    const start = { ...carry };
    const end = { ...carry, ...s.continuity };
    const changes = Object.entries(s.continuity)
      .filter(([k, v]) => start[k] !== v)
      .map(([key, to]) => ({ key, from: start[key] ?? null, to }));
    carry = end;
    return { start, end, changes };
  });
}

// ───────────────────────── Prompt from the specification ─────────────────────────

export interface PromptSection {
  label: string;
  text: string;
  /** 0 = essential; higher = dropped first if the prompt is too long. */
  priority: number;
}

const SIDE: Record<BlockingEntry["side"], string> = {
  left: "viewer-left",
  center: "viewer-center",
  right: "viewer-right",
  gone: "out of frame",
};

/** Una riga di blocking: "Mila viewer-left, near, standing, holding the bag, facing the car". */
export function blockingLine(e: BlockingEntry): string {
  const parts = [SIDE[e.side]];
  if (e.side !== "gone") {
    if (e.depth) parts.push(e.depth);
    if (e.posture) parts.push(e.posture);
    if (e.holds) parts.push(`holding ${e.holds}`);
    if (e.facing) parts.push(`facing ${e.facing}`);
  }
  return `${e.who} ${parts.join(", ")}`;
}

/** Who is in frame at the start (side other than gone). */
export function inFrame(entries: BlockingEntry[]): string[] {
  return entries.filter((e) => e.side !== "gone").map((e) => e.who);
}

function blockingText(b: Blocking, which: "start" | "end"): string {
  const list = b[which];
  const cam = b.camera ? ` (camera ${b.camera})` : "";
  return `Blocking in viewer coordinates${cam}, screen sides hold for the whole shot and nobody crosses the frame unless stated: ${list.map(blockingLine).join("; ")}.`;
}

/** Fixed prohibitions at the end of every clip: no text, no extra people, no music. */
export const CLIP_RESTRICTIONS =
  "Restrictions: no on-screen text, captions, logos or brand marks; no people other than those named; no music, only the natural sounds of this place; nothing appears or disappears without a visible cause.";

const bullets = (state: ContinuityState) =>
  Object.entries(state)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

/** Sections of a keyframe prompt (first frame of the shot). */
const hardRules = (project: { invariants?: string[] }): PromptSection[] =>
  project.invariants?.length
    ? [{ label: "hard_rules", text: `Hard rules, true in every frame:\n${project.invariants.map((r) => `- ${r}`).join("\n")}`, priority: 1 }]
    : [];

export function keyframeSections(scene: Scene, state: ShotState, project: Pick<Project, "geography"> & { invariants?: string[] }): PromptSection[] {
  const onLocation = scene.useGeography !== false;
  const out: PromptSection[] = [{ label: "base", text: scene.visualPrompt.trim(), priority: 0 }, ...hardRules(project)];
  if (scene.actionStart.trim()) out.push({ label: "frame", text: `This frame shows: ${scene.actionStart.trim()}`, priority: 1 });
  if (scene.camera.trim()) out.push({ label: "camera", text: `Camera: ${scene.camera.trim()}`, priority: 1 });
  if (scene.blocking?.start.length) {
    const who = inFrame(scene.blocking.start);
    if (who.length) out.push({ label: "cast", text: `In frame only: ${who.join(", ")}. Nobody else appears.`, priority: 1 });
    out.push({ label: "blocking", text: blockingText(scene.blocking, "start"), priority: 1 });
  }
  if (Object.keys(state.start).length) {
    out.push({ label: "state", text: `State of the scene in this frame (must be respected exactly):\n${bullets(state.start)}`, priority: 2 });
  }
  if (scene.mustNot.length) out.push({ label: "never", text: `Never: ${scene.mustNot.join("; ")}.`, priority: 2 });
  if (onLocation && project.geography.trim()) out.push({ label: "geography", text: `Location geography (fixed for the whole film): ${project.geography.trim()}`, priority: 3 });
  return out;
}

/**
 * Maximum length of a clip prompt. Video models follow the first lines and treat the
 * rest as noise: prompts of 8,000-11,000 characters with all the rules of the film produced
 * wrong backgrounds, duplicated objects and the geographies of other scenes (2026-12-14).
 * Lowered to ~100 words (2026-12-16): the models were trained on short prompts, and the long ones
 * with many rules still gave wrong results. Override with CLIP_PROMPT_MAX in .env.
 */
export const CLIP_PROMPT_MAX = Number(process.env.CLIP_PROMPT_MAX) > 0 ? Number(process.env.CLIP_PROMPT_MAX) : 700;

/** Fixed prohibitions at the end of every clip, in short form. */
export const CLIP_RESTRICTIONS_SHORT = "Clean image, free of text and logos. Only the people and objects of the first frame; every change has a visible cause.";

export interface ClipPromptOptions {
  /**
   * Opening line that binds the first frame. For reference models (reference-to-video) it is
   * the only way to say that Image 1 is the first frame: it goes at the top, not at the bottom.
   */
  anchor?: string;
  /** "Keep X exactly as in Image N" lines for the elements passed as references. */
  identity?: string[];
  nativeAudio?: boolean;
}

/**
 * Clip prompt: only what MOVES in this shot. The composition, the geography and the
 * look of people and objects are already in the first frame (and in its rules, checked on the
 * keyframe): repeating them here makes the model forget them. Order: first frame, action, end, camera, prohibitions.
 */
export function clipSections(scene: Scene, opts: ClipPromptOptions = {}): PromptSection[] {
  const out: PromptSection[] = [];
  if (opts.anchor) out.push({ label: "anchor", text: opts.anchor, priority: 0 });
  out.push({ label: "base", text: (scene.motionPrompt || scene.visualPrompt).trim(), priority: 0 });
  if (scene.actionEnd.trim()) out.push({ label: "end", text: `By the end of the shot: ${scene.actionEnd.trim()}`, priority: 1 });
  if (scene.camera.trim()) out.push({ label: "camera", text: `Camera: ${scene.camera.trim()}`, priority: 1 });
  if (scene.mustNot.length) out.push({ label: "never", text: `Never: ${scene.mustNot.join("; ")}.`, priority: 1 });
  if (scene.blocking) {
    const who = [...new Set(inFrame([...scene.blocking.start, ...scene.blocking.end]))];
    if (who.length) out.push({ label: "cast", text: `Only ${who.join(", ")} appear.`, priority: 2 });
  }
  if (opts.identity?.length) out.push({ label: "identity", text: opts.identity.join(" "), priority: 2 });
  if (scene.acting.trim()) out.push({ label: "acting", text: `Performance: ${scene.acting.trim()}`, priority: 3 });
  out.push({
    label: "restrictions",
    text: opts.nativeAudio ? `${CLIP_RESTRICTIONS_SHORT} Natural sound effects only.` : CLIP_RESTRICTIONS_SHORT,
    priority: 2,
  });
  return out;
}

/**
 * Joins the sections and, if `render(text)` exceeds `maxChars`, drops the least important sections
 * (highest priority number first). Returns the final prompt and the dropped sections.
 */
export function fitSections(
  sections: PromptSection[],
  render: (text: string) => string,
  maxChars?: number,
): { prompt: string; dropped: string[] } {
  let kept = [...sections];
  const dropped: string[] = [];
  const join = (secs: PromptSection[]) => secs.map((s) => s.text).join("\n");
  let prompt = render(join(kept));
  while (maxChars && prompt.length > maxChars) {
    const worst = kept.reduce<PromptSection | null>((w, s) => (s.priority > 0 && (!w || s.priority >= w.priority) ? s : w), null);
    if (!worst) break;
    kept = kept.filter((s) => s !== worst);
    dropped.push(worst.label);
    prompt = render(join(kept));
  }
  if (maxChars && prompt.length > maxChars) prompt = prompt.slice(0, maxChars);
  return { prompt, dropped };
}

// ───────────────────────── Shot-list review ─────────────────────────

export type ReviewSeverity = "error" | "warning" | "info";

export interface DirectionIssue {
  /** Position of the scene (1, 2, ...), null if it concerns the project. */
  scene: number | null;
  severity: ReviewSeverity;
  code: string;
  message: string;
  suggestion?: string;
}

interface RiskRule {
  code: string;
  pattern: RegExp;
  severity: ReviewSeverity;
  message: string;
  suggestion: string;
  /** Skips the rule if the scene (or the inherited state) already resolves it (e.g. the state of the doors). */
  unless?: (scene: Scene, state: ShotState) => boolean;
}

const hasKey = (scene: Scene, re: RegExp) => Object.keys(scene.continuity).some((k) => re.test(k)) || scene.mustNot.some((m) => re.test(m));

/**
 * Actions that video models often get wrong (also found in real tests). Each rule says
 * what is at risk and how to rewrite the shot. The patterns cover English and Italian scene text.
 */
export const RISK_RULES: RiskRule[] = [
  {
    code: "backward_motion",
    pattern: /\b(walk|walks|walking|step|steps|stepping|run|runs|running|moves?|moving|backs?)\s+(away\s+)?(backwards?|in reverse)\b|\bmoonwalk|all'indietro|a ritroso|indietreggia/i,
    severity: "warning",
    message: "A person moving backwards: models render it as an unnatural glide.",
    suggestion: "Have them turn and walk forwards, or cut on the action and pick it up from another angle.",
  },
  {
    code: "pov_small_subject",
    pattern: /\bPOV\b|point of view|over the dashboard|soggettiva|dal posto di guida/i,
    severity: "warning",
    message: "POV shot: small, distant subjects come out of scale or look as if they rest on foreground objects.",
    suggestion: "Prefer an over-the-shoulder shot or a medium shot; give the distance in metres and where the subject stands (e.g. 'on the asphalt, 15 m ahead').",
  },
  {
    code: "driverless_vehicle",
    pattern: /\b(empty|driverless|unmanned|no driver|nobody inside|without (a )?driver)\b|\brolls?\b|\brolling\b|senza (conducente|guidatore|nessuno)|vuota|scivola|rotola/i,
    severity: "warning",
    message: "Vehicle moving without a driver: models start the engine, close the doors or make it follow the bend.",
    suggestion: "Write: engine off, no smoke or dust, walking-pace speed, straight trajectory; put the prohibitions in mustNot and use an end frame.",
    unless: (s) => s.mustNot.length >= 2,
  },
  {
    code: "door_state",
    pattern: /\bdoors?\b|portier/i,
    severity: "warning",
    message: "Doors are mentioned but their state is not fixed: the model may open or close them by itself.",
    suggestion: "Add a key such as 'car.doors' (open/closed, which side) to continuity and, if needed, a prohibition in mustNot.",
    unless: (s, st) => hasKey(s, /door|portier/i) || Object.keys(st.start).some((k) => /door|portier/i.test(k)),
  },
  {
    code: "object_appears",
    pattern: /\b(grab|grabs|grabbing|snatch|snatches|picks? up|pulls? out|hands? over|takes? the)\b|afferra|prende|raccoglie|recupera|porge/i,
    severity: "warning",
    message: "Grabbing an object: the object may appear from nowhere or change shape mid-action.",
    suggestion: "Show the object already in the first frame, write where it is in continuity and consider an end frame with the object in hand.",
  },
  {
    code: "falling_vehicle",
    pattern: /\b(falls?|falling|plunges?|tumbles?|drops?)\b.*\b(cliff|edge|ravine|off)\b|\b(over|off) the (cliff|edge)\b|precipita|cade (giù|nel)|burrone/i,
    severity: "warning",
    message: "Vehicle falling: often rendered as an object hanging in the air or a 2D cut-out.",
    suggestion: "Describe the physics step by step (front wheel over the edge, the nose tips, it disappears past the edge), static camera, short shot.",
    unless: (s) => /front wheels?|nose tips|ruot[ae] anterior|il muso si inclina/i.test(s.motionPrompt) && s.mustNot.length >= 2,
  },
  {
    code: "emotion_words",
    pattern: /\b(sad(ly)?|happy|happily|relieved|relief|scared|frightened|terrified|angry|angrily|nervous(ly)?|anxious(ly)?|surprised|shocked|panicked|gasps?|sighs?|sobs?)\b|sollievo|sollevat|spaventat|terrorizzat|felice|triste|arrabbiat|sospir/i,
    severity: "warning",
    message: "Emotions written as adjectives or breaths: the model performs the grimace, not the person (fake or over-acted faces).",
    suggestion: "Describe what the eyes, hands and body weight do, and put the acting task in the acting field (goal and tactic, the gaze as an action).",
    unless: (s) => s.acting.trim().length > 0,
  },
  {
    code: "zoom",
    pattern: /\bzoom/i,
    severity: "warning",
    message: "Zoom: models render it as an unnatural digital enlargement.",
    suggestion: "Write a physical camera movement: push-in, pull-out, dolly, at a stated speed and distance.",
  },
  {
    code: "equipment_word",
    pattern: /\b(drone|fpv|gimbal|steadicam|cameraman|camera operator)\b/i,
    severity: "warning",
    message: "Naming the equipment makes it appear in the shot (e.g. a drone in the sky).",
    suggestion: "Describe the path of the camera, not the instrument (e.g. 'high aerial view gliding forward over the road').",
  },
  {
    code: "eyeline_camera",
    pattern: /\b(looks?|staring|stares|glances?) (at|into) (the )?(camera|lens)\b|guarda in camera/i,
    severity: "info",
    message: "Looking into the camera: breaks the fourth wall.",
    suggestion: "Only if intended (e.g. a closing shot addressed to the viewer); otherwise the gaze passes beside the lens towards whoever is looking.",
  },
  {
    code: "text_in_frame",
    pattern: /\b(text|caption|lettering|signage|headline|written)\b|scritta|testo in/i,
    severity: "info",
    message: "Text in the frame: video models distort it.",
    suggestion: "Add the text in editing, not in the generation.",
  },
];

/** Minimum and maximum duration accepted by the clip model (if declared). */
export interface ClipModelLimits {
  id: string;
  minS?: number;
  maxS?: number;
}

const words = (t: string) =>
  t
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 3);

/**
 * Direction review of the shot list: what is missing, what risks coming out badly, what does not
 * add up between one scene and the next. Errors must be fixed before generating; warnings should be weighed.
 */
export function reviewStoryboard(
  project: Pick<Project, "geography"> & { aspectRatio?: string },
  scenes: Scene[],
  clipModelFor: (scene: Scene) => ClipModelLimits | null = () => null,
  /** How many characters (elements of kind character) the scene mentions. */
  castCount: (scene: Scene) => number = () => 0,
): { issues: DirectionIssue[]; states: (ShotState & { scene: number; title: string })[] } {
  const issues: DirectionIssue[] = [];
  const states = shotStates(scenes);

  if (!project.geography.trim() && scenes.length > 1) {
    issues.push({
      scene: null,
      severity: "warning",
      code: "missing_geography",
      message: "The location geography is missing.",
      suggestion:
        "Write it with update_project: driving side, number of lanes, direction of travel, slope, bends, where things stop, landmarks. It goes into every prompt and every check.",
    });
  }

  scenes.forEach((scene, i) => {
    const n = scene.position;
    const state = states[i]!;
    const text = [scene.visualPrompt, scene.motionPrompt, scene.actionStart, scene.actionEnd].join("\n");

    if (!scene.actionStart.trim() || !scene.actionEnd.trim()) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "missing_start_end",
        message: `The ${!scene.actionStart.trim() ? "starting" : "final"} state of the shot is missing: the model decides by itself how the action begins or ends.`,
        suggestion: "Fill in actionStart and actionEnd: who is there, where, in what position, what they hold.",
      });
    }
    if (!scene.camera.trim()) {
      issues.push({ scene: n, severity: "warning", code: "missing_camera", message: "The direction is missing (framing, lens, camera position and movement)." });
    }
    if (scene.shotType === "other") {
      issues.push({ scene: n, severity: "info", code: "missing_shot_type", message: "Shot type not given: no recommended model for this scene." });
    }
    if ((scene.shotType === "vehicle" || scene.shotType === "action") && scene.mustNot.length === 0) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "missing_must_not",
        message: "Action shot without prohibitions.",
        suggestion: "List in mustNot the typical mistakes to avoid (doors that close by themselves, objects that appear, a car that starts on its own...).",
      });
    }

    for (const rule of RISK_RULES) {
      if (rule.pattern.test(text) && !(rule.unless?.(scene, state) ?? false)) {
        issues.push({ scene: n, severity: rule.severity, code: rule.code, message: rule.message, suggestion: rule.suggestion });
      }
    }

    const vertical = project.aspectRatio === "9:16";
    if (vertical && /\b(pans?|panning|tracks? (sideways|laterally|left|right)|lateral|trucks? (left|right)|arcs? around|orbits?)\b|panoramica|carrellata laterale/i.test(text + scene.camera)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "vertical_sideways_move",
        message: "Sideways movement in 9:16: in vertical format, pans and lateral tracking shots cut off subjects and confuse the space.",
        suggestion: "Work in depth: the camera leads or follows the subject, push-in, pull-out, rises or descents; subjects and action in the centre.",
      });
    }
    if (castCount(scene) >= 2 && !scene.blocking?.start.length) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "missing_blocking",
        message: "Two or more characters without blocking: the model picks sides, distances and who looks at whom by itself.",
        suggestion: "Fill in blocking with screen side, depth, posture and what each one holds, at the start and at the end.",
      });
    }
    const contact = /\b(grab|grabs|catch|catches|snatch|snatches|hit|hits|throw|throws|lift|lifts|fall|falls|push|pushes|pulls? out|picks? up)\b|afferra|prende al volo|lancia|solleva|cade|spinge/i;
    if (contact.test(scene.actionEnd) && !contact.test(scene.motionPrompt + scene.actionStart)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "late_contact",
        message: "A contact (grab, throw, fall) happens only in the last frame: models render it badly or do not complete it.",
        suggestion: "Put it in the middle of the clip with before, contact and after; say which hand does what and where the feet are. The last frame shows the after.",
      });
    }
    const stillWords = /\b(static|still|motionless|holds? still|frozen)\b|immobil|ferm[oa] immagine/i;
    const frozen = stillWords.test(scene.motionPrompt) || (!scene.motionPrompt.trim() && stillWords.test(scene.camera));
    if (frozen && !scene.acting.trim() && !/\b(push-?in|pull-?out|dolly|rolls?|drives?|walks?|moves?)\b/i.test(scene.motionPrompt + " " + scene.camera)) {
      issues.push({
        scene: n,
        severity: "info",
        code: "frozen_shot",
        message: "Static shot: it looks like a freeze frame.",
        suggestion: "Give the eyes and hands something to do, or add a slow push-in of the camera.",
      });
    }
    if ((scene.shotType === "product" || scene.shotType === "packshot") && /\b(water|drip|drops?|splash|pour|mist|steam|rain|liquid|condensation)\b|acqua|gocc|vapore|nebbia|pioggia/i.test(text)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "liquid_on_product",
        message: "Liquids or steam near the product: they tend to cover or stain it.",
        suggestion: "Keep them away from or behind the product and write that the product stays dry and identical.",
      });
    }
    if ((scene.shotType === "character" || scene.shotType === "action") && !scene.acting.trim() && /\b(react|reaction|face|expression|looks)\b|reazion|espression|volto|viso/i.test(text)) {
      issues.push({
        scene: n,
        severity: "info",
        code: "missing_acting",
        message: "A face has to act but the acting task is missing.",
        suggestion: "Fill in acting: stage direction, motive, goal, obstacle, tactic with the gaze as an action.",
      });
    }
    if (i === 0 && scenes.length > 2 && /\b(walks? (slowly|out)|strolls?|arrives?|calm(ly)?|slowly|gently)\b|lentamente|passeggia|arriva|esce di casa|con calma/i.test(text) && !/\b(rush|runs?|fast|energetic|quick|bursts?)\b|corre|energic|di corsa|veloce/i.test(text)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "weak_hook",
        message: "The video opens on a calm arrival: the first seconds decide whether the viewer stays.",
        suggestion: "Open inside the most charged action or with an energetic movement (a decisive step, a door opening, a quick gesture).",
      });
    }

    const actions = (scene.motionPrompt.match(/\b(then|after that|finally|and then)\b|\bpoi\b|\bquindi\b|\binfine\b/gi) ?? []).length;
    if (actions >= 2) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "too_many_actions",
        message: "Too many actions in sequence in the same clip.",
        suggestion: "At most one or two actions per 5 s clip: split the scene or cut on the action.",
      });
    }

    if (scene.motionPrompt.length > 700) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "long_motion",
        message: `motionPrompt of ${scene.motionPrompt.length} characters: an action that needs this long a description usually does not fit in one clip.`,
        suggestion: "Split the scene into short shots with a cut on the action, and leave only the movement in motionPrompt.",
      });
    }
    const vehicleMoves = /\b(rolls?|rolling|drives?|driving|slides?|moves? forward)\b/i.test(scene.motionPrompt);
    const grab = /\b(grabs?|takes?|lifts?|reaches? (?:over|into)|snatch(?:es)?|afferra|prende)\b/i.test(scene.motionPrompt);
    if (vehicleMoves && grab) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "moving_contact",
        message: "A moving vehicle and a grab of an object in the same clip: video models almost always get one of the two wrong.",
        suggestion: "Separate shots: the vehicle starting, the hand grabbing (detail), the vehicle moving away.",
      });
    }

    if (grab && !/@[a-z0-9]/i.test(scene.motionPrompt + " " + scene.actionEnd)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "grab_without_mention",
        message: "Someone takes or moves an object, but motionPrompt and actionEnd mention no element with @handle.",
        suggestion: "Mention the product with @handle (e.g. 'she lifts @bag'): this way the clip requires an end frame or the product references and the model does not invent it.",
      });
    }

    const lim = clipModelFor(scene);
    if (lim?.minS !== undefined && scene.durationS < lim.minS) {
      issues.push({
        scene: n,
        severity: "info",
        code: "duration_below_model",
        message: `Duration ${scene.durationS} s is below the minimum of model ${lim.id} (${lim.minS} s): the clip will have to be trimmed in editing.`,
      });
    }
    if (scene.durationS > 10) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "long_clip",
        message: `${scene.durationS} s clip: beyond 10 s models lose coherence.`,
        suggestion: "Split into two shots with a cut on the action.",
      });
    }

    // Every change of state must be a described action, otherwise nobody generates it.
    const described = new Set(words([scene.motionPrompt, scene.actionEnd].join(" ")));
    for (const c of state.changes) {
      if (c.from === null || scene.transition === "time_jump") continue;
      const mentioned = [...words(c.key.replace(/[._]/g, " ")), ...words(c.to)].some((w) => described.has(w));
      if (!mentioned) {
        issues.push({
          scene: n,
          severity: "warning",
          code: "undescribed_change",
          message: `"${c.key}" changes from "${c.from}" to "${c.to}" but the action does not describe it.`,
          suggestion: "Describe the change in motionPrompt or actionEnd, or fix the state.",
        });
      }
    }

    if (i > 0) {
      const prev = scenes[i - 1]!;
      if (scene.transition === "continuous") {
        issues.push({
          scene: n,
          severity: "info",
          code: "chain_from_previous",
          message: "Continuous transition: the clip must be generated starting from the last frame of the previous scene.",
          suggestion: "Approve the previous clip first, then generate with chainFromPrevious: true.",
        });
      }
      // Position match: whoever was there at the end of the previous scene must start from the same side.
      if (prev.blocking?.end.length && scene.blocking?.start.length && scene.transition !== "time_jump") {
        for (const before of prev.blocking.end) {
          const after = scene.blocking.start.find((e) => e.who.toLowerCase() === before.who.toLowerCase());
          if (!after || before.side === "gone" || after.side === "gone") continue;
          if (before.side !== after.side && (before.side === "center") === (after.side === "center") ) {
            issues.push({
              scene: n,
              severity: scene.transition === "continuous" ? "error" : "warning",
              code: "blocking_side_jump",
              message: `${before.who} ends scene ${prev.position} on the ${SIDE[before.side]} and starts scene ${n} on the ${SIDE[after.side]}: it looks like a jump.`,
              suggestion: "Keep the same screen side across the cut, or show the move in one of the two shots.",
            });
          }
          if (before.holds && after.holds && before.holds.toLowerCase() !== after.holds.toLowerCase()) {
            issues.push({
              scene: n,
              severity: "warning",
              code: "blocking_holds_change",
              message: `${before.who} holds "${before.holds}" at the end of scene ${prev.position} and "${after.holds}" at the start of scene ${n}.`,
              suggestion: "Align what they hold, or show the handover.",
            });
          }
        }
      }
      const opposite =
        (prev.screenDirection === "left_to_right" && scene.screenDirection === "right_to_left") ||
        (prev.screenDirection === "right_to_left" && scene.screenDirection === "left_to_right");
      if (opposite && scene.transition !== "time_jump") {
        issues.push({
          scene: n,
          severity: "warning",
          code: "screen_direction_flip",
          message: "The screen direction flips relative to the previous scene (180-degree rule): the subject seems to go back.",
          suggestion: "Keep the same direction, or insert a neutral shot (toward or away from the camera) between the two.",
        });
      }
    }
  });

  return {
    issues,
    states: states.map((s, i) => ({ ...s, scene: scenes[i]!.position, title: scenes[i]!.title })),
  };
}
