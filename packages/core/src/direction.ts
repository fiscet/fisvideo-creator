import type { Blocking, BlockingEntry, ContinuityState, Project, Scene } from "./domain/types.js";

/**
 * Regia: stato di continuità tra le scene, compilazione dei prompt dalla specifica di inquadratura
 * e revisione della scaletta prima di spendere. Funzioni pure, senza database né provider.
 */

export interface StateChange {
  key: string;
  from: string | null;
  to: string;
}

export interface ShotState {
  /** Stato nel primo frame (= stato finale della scena precedente). */
  start: ContinuityState;
  /** Stato nell'ultimo frame. */
  end: ContinuityState;
  /** Chiavi che cambiano durante l'inquadratura. */
  changes: StateChange[];
}

/** Calcola lo stato iniziale e finale di ogni scena, ereditando quello della precedente. */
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

// ───────────────────────── Prompt dalla specifica ─────────────────────────

export interface PromptSection {
  label: string;
  text: string;
  /** 0 = indispensabile; più alto = si toglie per primo se il prompt è troppo lungo. */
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

/** Chi è in campo all'inizio (lato diverso da gone). */
export function inFrame(entries: BlockingEntry[]): string[] {
  return entries.filter((e) => e.side !== "gone").map((e) => e.who);
}

function blockingText(b: Blocking, which: "start" | "end"): string {
  const list = b[which];
  const cam = b.camera ? ` (camera ${b.camera})` : "";
  return `Blocking in viewer coordinates${cam}, screen sides hold for the whole shot and nobody crosses the frame unless stated: ${list.map(blockingLine).join("; ")}.`;
}

/** Divieti fissi in coda a ogni clip: niente testo, niente persone in più, niente musica. */
export const CLIP_RESTRICTIONS =
  "Restrictions: no on-screen text, captions, logos or brand marks; no people other than those named; no music, only the natural sounds of this place; nothing appears or disappears without a visible cause.";

const bullets = (state: ContinuityState) =>
  Object.entries(state)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

/** Sezioni del prompt di un keyframe (primo frame dell'inquadratura). */
const hardRules = (project: { invariants?: string[] }): PromptSection[] =>
  project.invariants?.length
    ? [{ label: "hard_rules", text: `Hard rules, true in every frame:\n${project.invariants.map((r) => `- ${r}`).join("\n")}`, priority: 1 }]
    : [];

export function keyframeSections(scene: Scene, state: ShotState, project: Pick<Project, "geography"> & { invariants?: string[] }): PromptSection[] {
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
  if (project.geography.trim()) out.push({ label: "geography", text: `Location geography (fixed for the whole film): ${project.geography.trim()}`, priority: 3 });
  return out;
}

/** Sezioni del prompt di una clip: azione, inizio e fine, cosa resta fermo, cosa cambia, divieti. */
export function clipSections(
  scene: Scene,
  state: ShotState,
  project: Pick<Project, "geography"> & { invariants?: string[]; nativeAudio?: boolean },
): PromptSection[] {
  const out: PromptSection[] = [{ label: "base", text: (scene.motionPrompt || scene.visualPrompt).trim(), priority: 0 }, ...hardRules(project)];
  if (scene.actionStart.trim()) out.push({ label: "start", text: `Shot starts: ${scene.actionStart.trim()}`, priority: 1 });
  if (scene.actionEnd.trim()) out.push({ label: "end", text: `Shot ends: ${scene.actionEnd.trim()}`, priority: 1 });
  if (scene.blocking?.start.length) {
    const who = inFrame([...scene.blocking.start, ...scene.blocking.end]);
    if (who.length) out.push({ label: "cast", text: `In frame only: ${[...new Set(who)].join(", ")}. Nobody else appears.`, priority: 1 });
    out.push({ label: "blocking", text: blockingText(scene.blocking, "start"), priority: 1 });
    if (scene.blocking.end.length) {
      out.push({ label: "blocking_end", text: `At the end of the shot: ${scene.blocking.end.map(blockingLine).join("; ")}.`, priority: 1 });
    }
  }
  if (scene.acting.trim()) {
    out.push({
      label: "acting",
      text: `Acting task (the work happens in the eyes and hands; no frozen or glassy stare, natural blinks): ${scene.acting.trim()}`,
      priority: 2,
    });
  }
  if (state.changes.length) {
    const lines = state.changes.map((c) => `- ${c.key}: ${c.from ?? "(not set)"} -> ${c.to}`).join("\n");
    out.push({ label: "changes", text: `Only these changes happen during the shot:\n${lines}`, priority: 1 });
  }
  const changed = new Set(state.changes.map((c) => c.key));
  const steady = Object.fromEntries(Object.entries(state.start).filter(([k]) => !changed.has(k)));
  if (Object.keys(steady).length) {
    out.push({ label: "steady", text: `Everything else stays exactly as it is for the whole shot:\n${bullets(steady)}`, priority: 3 });
  }
  if (scene.mustNot.length) out.push({ label: "never", text: `Never in this shot: ${scene.mustNot.join("; ")}.`, priority: 2 });
  if (scene.camera.trim()) out.push({ label: "camera", text: `Camera: ${scene.camera.trim()}`, priority: 1 });
  if (project.geography.trim()) out.push({ label: "geography", text: `Location geography (fixed for the whole film): ${project.geography.trim()}`, priority: 4 });
  out.push({
    label: "restrictions",
    text: project.nativeAudio
      ? "Restrictions: no on-screen text, captions, logos or brand marks; no people other than those named; generate synchronized natural sound effects and, only when requested by the shot prompt, an energetic music bed; nothing appears or disappears without a visible cause."
      : CLIP_RESTRICTIONS,
    priority: 3,
  });
  return out;
}

/**
 * Unisce le sezioni e, se `render(testo)` supera `maxChars`, toglie le sezioni meno importanti
 * (priorità più alta per prima). Restituisce il prompt finale e le sezioni tolte.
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

// ───────────────────────── Revisione della scaletta ─────────────────────────

export type ReviewSeverity = "error" | "warning" | "info";

export interface DirectionIssue {
  /** Posizione della scena (1, 2, ...), null se riguarda il progetto. */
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
  /** Salta la regola se la scena (o lo stato ereditato) la risolve già (es. lo stato delle portiere). */
  unless?: (scene: Scene, state: ShotState) => boolean;
}

const hasKey = (scene: Scene, re: RegExp) => Object.keys(scene.continuity).some((k) => re.test(k)) || scene.mustNot.some((m) => re.test(m));

/**
 * Azioni che i modelli video sbagliano spesso (emerse anche dai test reali). Ogni regola dice
 * cosa rischia e come riscrivere l'inquadratura. Le espressioni coprono inglese e italiano.
 */
export const RISK_RULES: RiskRule[] = [
  {
    code: "backward_motion",
    pattern: /\b(walk|walks|walking|step|steps|stepping|run|runs|running|moves?|moving|backs?)\s+(away\s+)?(backwards?|in reverse)\b|\bmoonwalk|all'indietro|a ritroso|indietreggia/i,
    severity: "warning",
    message: "Una persona che si muove all'indietro: i modelli la rendono come scivolamento innaturale.",
    suggestion: "Falla girare e camminare in avanti, oppure taglia sull'azione e riprendi da un'altra angolazione.",
  },
  {
    code: "pov_small_subject",
    pattern: /\bPOV\b|point of view|over the dashboard|soggettiva|dal posto di guida/i,
    severity: "warning",
    message: "Soggettiva: i soggetti piccoli e lontani escono fuori scala o sembrano appoggiati sugli oggetti in primo piano.",
    suggestion: "Preferisci una ripresa over-the-shoulder o un campo medio; indica la distanza in metri e dove poggia il soggetto (es. 'on the asphalt, 15 m ahead').",
  },
  {
    code: "driverless_vehicle",
    pattern: /\b(empty|driverless|unmanned|no driver|nobody inside|without (a )?driver)\b|\brolls?\b|\brolling\b|senza (conducente|guidatore|nessuno)|vuota|scivola|rotola/i,
    severity: "warning",
    message: "Veicolo che si muove senza conducente: i modelli lo fanno partire a motore, chiudono le portiere o gli fanno seguire la curva.",
    suggestion: "Scrivi: motore spento, nessun fumo o polvere, velocità a passo d'uomo, traiettoria dritta; metti i divieti in mustNot e usa un frame finale.",
    unless: (s) => s.mustNot.length >= 2,
  },
  {
    code: "door_state",
    pattern: /\bdoors?\b|portier/i,
    severity: "warning",
    message: "Si parla di portiere ma il loro stato non è fissato: il modello può aprirle o chiuderle da solo.",
    suggestion: "Aggiungi in continuity una chiave come 'auto.portiere' (aperte/chiuse, quale lato) e, se serve, un divieto in mustNot.",
    unless: (s, st) => hasKey(s, /door|portier/i) || Object.keys(st.start).some((k) => /door|portier/i.test(k)),
  },
  {
    code: "object_appears",
    pattern: /\b(grab|grabs|grabbing|snatch|snatches|picks? up|pulls? out|hands? over|takes? the)\b|afferra|prende|raccoglie|recupera|porge/i,
    severity: "warning",
    message: "Presa di un oggetto: rischio che l'oggetto compaia dal nulla o cambi forma a metà azione.",
    suggestion: "Fai vedere l'oggetto già nel primo frame, scrivi dove si trova in continuity e valuta un frame finale con l'oggetto in mano.",
  },
  {
    code: "falling_vehicle",
    pattern: /\b(falls?|falling|plunges?|tumbles?|drops?)\b.*\b(cliff|edge|ravine|off)\b|\b(over|off) the (cliff|edge)\b|precipita|cade (giù|nel)|burrone/i,
    severity: "warning",
    message: "Caduta di un veicolo: spesso resa come oggetto sospeso in aria o ritaglio 2D.",
    suggestion: "Descrivi la fisica passo per passo (ruota anteriore oltre il ciglio, il muso si inclina, sparisce oltre il bordo), camera ferma, inquadratura breve.",
    unless: (s) => /front wheels?|nose tips|ruot[ae] anterior|il muso si inclina/i.test(s.motionPrompt) && s.mustNot.length >= 2,
  },
  {
    code: "emotion_words",
    pattern: /\b(sad(ly)?|happy|happily|relieved|relief|scared|frightened|terrified|angry|angrily|nervous(ly)?|anxious(ly)?|surprised|shocked|panicked|gasps?|sighs?|sobs?)\b|sollievo|sollevat|spaventat|terrorizzat|felice|triste|arrabbiat|sospir/i,
    severity: "warning",
    message: "Emozioni scritte come aggettivi o respiri: il modello recita la smorfia, non la persona (volti finti o sovra-recitati).",
    suggestion: "Descrivi cosa fanno occhi, mani e peso del corpo, e metti il compito d'attore nel campo acting (obiettivo e tattica, lo sguardo come azione).",
    unless: (s) => s.acting.trim().length > 0,
  },
  {
    code: "zoom",
    pattern: /\bzoom/i,
    severity: "warning",
    message: "Zoom: i modelli lo rendono come un ingrandimento digitale innaturale.",
    suggestion: "Scrivi un movimento fisico di camera: push-in, pull-out, dolly, a velocità e distanza dichiarate.",
  },
  {
    code: "equipment_word",
    pattern: /\b(drone|fpv|gimbal|steadicam|cameraman|camera operator)\b/i,
    severity: "warning",
    message: "Nominare l'attrezzatura la fa comparire nell'inquadratura (es. un drone in cielo).",
    suggestion: "Descrivi il percorso della camera, non lo strumento (es. 'high aerial view gliding forward over the road').",
  },
  {
    code: "eyeline_camera",
    pattern: /\b(looks?|staring|stares|glances?) (at|into) (the )?(camera|lens)\b|guarda in camera/i,
    severity: "info",
    message: "Sguardo in camera: rompe la quarta parete.",
    suggestion: "Solo se voluto (es. una chiusura rivolta allo spettatore); altrimenti lo sguardo passa a lato dell'obiettivo verso chi guarda.",
  },
  {
    code: "text_in_frame",
    pattern: /\b(text|caption|lettering|signage|headline|written)\b|scritta|testo in/i,
    severity: "info",
    message: "Testo nell'inquadratura: i modelli video lo deformano.",
    suggestion: "Aggiungi il testo in montaggio, non nella generazione.",
  },
];

/** Durata minima e massima accettate dal modello della clip (se dichiarate). */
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
 * Revisione di regia della scaletta: cosa manca, cosa rischia di venire male, cosa non torna tra
 * una scena e l'altra. Gli errori vanno corretti prima di generare; gli avvisi vanno valutati.
 */
export function reviewStoryboard(
  project: Pick<Project, "geography"> & { aspectRatio?: string },
  scenes: Scene[],
  clipModelFor: (scene: Scene) => ClipModelLimits | null = () => null,
  /** Quanti personaggi (element di tipo character) cita la scena. */
  castCount: (scene: Scene) => number = () => 0,
): { issues: DirectionIssue[]; states: (ShotState & { scene: number; title: string })[] } {
  const issues: DirectionIssue[] = [];
  const states = shotStates(scenes);

  if (!project.geography.trim() && scenes.length > 1) {
    issues.push({
      scene: null,
      severity: "warning",
      code: "missing_geography",
      message: "Manca la geografia della location.",
      suggestion:
        "Scrivila con update_project: lato di guida, numero di corsie, senso di marcia, pendenza, curve, dove si ferma chi, punti di riferimento. Entra in ogni prompt e nei controlli.",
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
        message: `Manca ${!scene.actionStart.trim() ? "lo stato iniziale" : "lo stato finale"} dell'inquadratura: il modello decide da solo come inizia o finisce l'azione.`,
        suggestion: "Compila actionStart e actionEnd: chi c'è, dove, in che posizione, cosa ha in mano.",
      });
    }
    if (!scene.camera.trim()) {
      issues.push({ scene: n, severity: "warning", code: "missing_camera", message: "Manca la regia (inquadratura, lente, posizione e movimento di camera)." });
    }
    if (scene.shotType === "other") {
      issues.push({ scene: n, severity: "info", code: "missing_shot_type", message: "Tipo di inquadratura non indicato: niente modello consigliato per questa scena." });
    }
    if ((scene.shotType === "vehicle" || scene.shotType === "action") && scene.mustNot.length === 0) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "missing_must_not",
        message: "Inquadratura d'azione senza divieti.",
        suggestion: "Elenca in mustNot gli errori tipici da evitare (portiere che si chiudono da sole, oggetti che compaiono, auto che parte a motore...).",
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
        message: "Movimento laterale in 9:16: nel formato verticale le panoramiche e le carrellate di lato tagliano i soggetti e confondono lo spazio.",
        suggestion: "Lavora in profondità: la camera precede o segue il soggetto, push-in, pull-out, salite o discese; soggetti e azione al centro.",
      });
    }
    if (castCount(scene) >= 2 && !scene.blocking?.start.length) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "missing_blocking",
        message: "Due o più personaggi senza blocking: il modello sceglie da solo lati, distanze e chi guarda chi.",
        suggestion: "Compila blocking con lato di schermo, profondità, postura e cosa tiene ciascuno, all'inizio e alla fine.",
      });
    }
    const contact = /\b(grab|grabs|catch|catches|snatch|snatches|hit|hits|throw|throws|lift|lifts|fall|falls|push|pushes|pulls? out|picks? up)\b|afferra|prende al volo|lancia|solleva|cade|spinge/i;
    if (contact.test(scene.actionEnd) && !contact.test(scene.motionPrompt + scene.actionStart)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "late_contact",
        message: "Un contatto (presa, lancio, caduta) avviene solo nell'ultimo frame: i modelli lo rendono male o non lo completano.",
        suggestion: "Mettilo a metà clip con prima, contatto e dopo; dì quale mano fa cosa e dove sono i piedi. L'ultimo frame mostra il dopo.",
      });
    }
    const stillWords = /\b(static|still|motionless|holds? still|frozen)\b|immobil|ferm[oa] immagine/i;
    const frozen = stillWords.test(scene.motionPrompt) || (!scene.motionPrompt.trim() && stillWords.test(scene.camera));
    if (frozen && !scene.acting.trim() && !/\b(push-?in|pull-?out|dolly|rolls?|drives?|walks?|moves?)\b/i.test(scene.motionPrompt + " " + scene.camera)) {
      issues.push({
        scene: n,
        severity: "info",
        code: "frozen_shot",
        message: "Inquadratura ferma: sembra un fermo immagine.",
        suggestion: "Dai a occhi e mani qualcosa da fare, oppure un lento push-in della camera.",
      });
    }
    if ((scene.shotType === "product" || scene.shotType === "packshot") && /\b(water|drip|drops?|splash|pour|mist|steam|rain|liquid|condensation)\b|acqua|gocc|vapore|nebbia|pioggia/i.test(text)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "liquid_on_product",
        message: "Liquidi o vapore vicino al prodotto: tendono a coprirlo o a sporcarlo.",
        suggestion: "Tienili lontani o dietro il prodotto e scrivi che il prodotto resta asciutto e identico.",
      });
    }
    if ((scene.shotType === "character" || scene.shotType === "action") && !scene.acting.trim() && /\b(react|reaction|face|expression|looks)\b|reazion|espression|volto|viso/i.test(text)) {
      issues.push({
        scene: n,
        severity: "info",
        code: "missing_acting",
        message: "Un volto deve recitare ma manca il compito d'attore.",
        suggestion: "Compila acting: direzione di scena, motivo, obiettivo, ostacolo, tattica con lo sguardo come azione.",
      });
    }
    if (i === 0 && scenes.length > 2 && /\b(walks? (slowly|out)|strolls?|arrives?|calm(ly)?|slowly|gently)\b|lentamente|passeggia|arriva|esce di casa|con calma/i.test(text) && !/\b(rush|runs?|fast|energetic|quick|bursts?)\b|corre|energic|di corsa|veloce/i.test(text)) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "weak_hook",
        message: "Il video si apre su un arrivo calmo: nei primi secondi si decide se lo spettatore resta.",
        suggestion: "Apri dentro l'azione più carica o con un movimento energico (un passo deciso, una porta che si apre, un gesto rapido).",
      });
    }

    const actions = (scene.motionPrompt.match(/\b(then|after that|finally|and then)\b|\bpoi\b|\bquindi\b|\binfine\b/gi) ?? []).length;
    if (actions >= 2) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "too_many_actions",
        message: "Troppe azioni in sequenza nella stessa clip.",
        suggestion: "Massimo una o due azioni per clip da 5 s: dividi la scena o taglia sull'azione.",
      });
    }

    const lim = clipModelFor(scene);
    if (lim?.minS !== undefined && scene.durationS < lim.minS) {
      issues.push({
        scene: n,
        severity: "info",
        code: "duration_below_model",
        message: `Durata ${scene.durationS} s sotto il minimo del modello ${lim.id} (${lim.minS} s): la clip andrà tagliata in montaggio.`,
      });
    }
    if (scene.durationS > 10) {
      issues.push({
        scene: n,
        severity: "warning",
        code: "long_clip",
        message: `Clip da ${scene.durationS} s: oltre i 10 s i modelli perdono coerenza.`,
        suggestion: "Dividi in due inquadrature con un taglio sull'azione.",
      });
    }

    // Ogni cambio di stato deve essere un'azione descritta, altrimenti nessuno la genera.
    const described = new Set(words([scene.motionPrompt, scene.actionEnd].join(" ")));
    for (const c of state.changes) {
      if (c.from === null || scene.transition === "time_jump") continue;
      const mentioned = [...words(c.key.replace(/[._]/g, " ")), ...words(c.to)].some((w) => described.has(w));
      if (!mentioned) {
        issues.push({
          scene: n,
          severity: "warning",
          code: "undescribed_change",
          message: `"${c.key}" passa da "${c.from}" a "${c.to}" ma l'azione non lo descrive.`,
          suggestion: "Descrivi il cambio in motionPrompt o actionEnd, oppure correggi lo stato.",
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
          message: "Transizione continua: la clip va generata partendo dall'ultimo frame della scena precedente.",
          suggestion: "Approva prima la clip precedente, poi generate con chainFromPrevious: true.",
        });
      }
      // Raccordo di posizione: chi c'era alla fine della scena precedente deve ripartire dallo stesso lato.
      if (prev.blocking?.end.length && scene.blocking?.start.length && scene.transition !== "time_jump") {
        for (const before of prev.blocking.end) {
          const after = scene.blocking.start.find((e) => e.who.toLowerCase() === before.who.toLowerCase());
          if (!after || before.side === "gone" || after.side === "gone") continue;
          if (before.side !== after.side && (before.side === "center") === (after.side === "center") ) {
            issues.push({
              scene: n,
              severity: scene.transition === "continuous" ? "error" : "warning",
              code: "blocking_side_jump",
              message: `${before.who} finisce la scena ${prev.position} a ${SIDE[before.side]} e inizia la scena ${n} a ${SIDE[after.side]}: sembra un salto.`,
              suggestion: "Tieni lo stesso lato di schermo attraverso il taglio, oppure mostra lo spostamento in una delle due inquadrature.",
            });
          }
          if (before.holds && after.holds && before.holds.toLowerCase() !== after.holds.toLowerCase()) {
            issues.push({
              scene: n,
              severity: "warning",
              code: "blocking_holds_change",
              message: `${before.who} tiene "${before.holds}" alla fine della scena ${prev.position} e "${after.holds}" all'inizio della ${n}.`,
              suggestion: "Allinea cosa tiene in mano, o mostra il passaggio.",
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
          message: "La direzione di schermo si inverte rispetto alla scena precedente (regola dei 180 gradi): sembra che il soggetto torni indietro.",
          suggestion: "Mantieni la stessa direzione, oppure inserisci un'inquadratura neutra (verso camera o di spalle) tra le due.",
        });
      }
    }
  });

  return {
    issues,
    states: states.map((s, i) => ({ ...s, scene: scenes[i]!.position, title: scenes[i]!.title })),
  };
}
