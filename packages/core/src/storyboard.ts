import * as z from "zod/v4";

/**
 * Formato della scaletta. Chi la produce (io in chat, un LLM dentro l'app, o tu
 * a mano) deve rispettare questo schema: è il contratto tra ideazione e produzione.
 * Nei prompt si citano gli element con @handle (es. "@mila abbraccia @nuvi-grande").
 */
const BlockingEntrySchema = z.object({
  who: z.string().min(1).describe("@handle o nome"),
  side: z.enum(["left", "center", "right", "gone"]).describe("Lato dello schermo visto dallo spettatore; gone = fuori campo"),
  depth: z.enum(["near", "middle", "far"]).optional(),
  posture: z.string().optional(),
  holds: z.string().optional().describe("Cosa tiene in mano"),
  facing: z.string().optional().describe("Dove guarda o verso dove è rivolto"),
});

export const BlockingSchema = z.object({
  camera: z.string().optional().describe("Da dove riprende la camera"),
  start: z.array(BlockingEntrySchema).default([]),
  end: z.array(BlockingEntrySchema).default([]),
});

export const SceneInputSchema = z.object({
  title: z.string().min(1).describe("Titolo breve della scena"),
  durationS: z.number().min(1).max(60).describe("Durata prevista in secondi"),
  visualPrompt: z
    .string()
    .min(5)
    .describe("Descrizione dell'inquadratura per il keyframe. Cita gli element con @handle."),
  motionPrompt: z.string().default("").describe("Cosa si muove nella clip (azione e movimento di camera)"),
  camera: z.string().default("").describe("Note di regia: inquadratura, lente, movimento"),
  voiceover: z.string().default("").describe("Testo parlato in questa scena, se c'è"),
  sfx: z.string().default("").describe("Effetti sonori desiderati, se servono"),
  shotType: z
    .enum(["product", "character", "vehicle", "action", "landscape", "packshot", "other"])
    .default("other")
    .describe("Tipo di inquadratura: decide il modello consigliato e le regole di regia"),
  actionStart: z.string().default("").describe("Primo frame: chi c'è, dove, in che posizione e cosa sta facendo"),
  actionEnd: z.string().default("").describe("Ultimo frame: come finisce l'azione e dove si trova ciascuno"),
  continuity: z
    .record(z.string(), z.string())
    .default({})
    .describe(
      "Stato a FINE inquadratura, solo chiavi che valgono o cambiano qui (es. {\"auto.posizione\": \"corsia destra, 3 m prima della curva a sinistra, muso in discesa\", \"auto.portiere\": \"chiuse\", \"borsa\": \"sedile passeggero\"}). Le scene successive lo ereditano.",
    ),
  mustNot: z.array(z.string()).default([]).describe("Cose che non devono succedere (es. 'la portiera non si chiude da sola')"),
  transition: z
    .enum(["cut", "match_cut", "continuous", "time_jump"])
    .default("cut")
    .describe("Ingresso dalla scena precedente. continuous = la camera prosegue: si concatena dall'ultimo frame"),
  screenDirection: z
    .enum(["left_to_right", "right_to_left", "toward_camera", "away_from_camera", "static"])
    .nullable()
    .default(null)
    .describe("Direzione del movimento principale sullo schermo (regola dei 180 gradi)"),
  blocking: BlockingSchema.nullable()
    .default(null)
    .describe("Posizioni in coordinate di schermo nel primo e nell'ultimo frame: obbligatorio con 2+ personaggi o un oggetto chiave"),
  acting: z
    .string()
    .default("")
    .describe(
      "Compito d'attore per chi reagisce o recita: direzione di scena, motivo, obiettivo, ostacolo, tattica con lo sguardo come azione. Niente aggettivi di emozione.",
    ),
  useGeography: z
    .boolean()
    .default(true)
    .describe("false se la scena è in un luogo diverso da quello descritto in geography (es. la villa in un film ambientato sulla strada): geografia e regole fisse non entrano nei suoi prompt"),
});

export const StoryboardSchema = z.object({
  logline: z.string().default("").describe("Idea del video in una frase"),
  scenes: z.array(SceneInputSchema).min(1).max(80),
});

export type SceneDraft = z.infer<typeof SceneInputSchema>;
export type Storyboard = z.infer<typeof StoryboardSchema>;
