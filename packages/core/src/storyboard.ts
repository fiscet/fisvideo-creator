import * as z from "zod/v4";

/**
 * Shot-list format. Whoever produces it (the assistant in chat, an LLM inside the app, or you
 * by hand) must follow this schema: it is the contract between ideation and production.
 * In prompts, elements are mentioned with @handle (e.g. "@mila hugs @nuvi-grande").
 */
const BlockingEntrySchema = z.object({
  who: z.string().min(1).describe("@handle or name"),
  side: z.enum(["left", "center", "right", "gone"]).describe("Screen side as seen by the viewer; gone = off screen"),
  depth: z.enum(["near", "middle", "far"]).optional(),
  posture: z.string().optional(),
  holds: z.string().optional().describe("What they hold in their hands"),
  facing: z.string().optional().describe("Where they look or which way they face"),
});

export const BlockingSchema = z.object({
  camera: z.string().optional().describe("Where the camera shoots from"),
  start: z.array(BlockingEntrySchema).default([]),
  end: z.array(BlockingEntrySchema).default([]),
});

export const SceneInputSchema = z.object({
  title: z.string().min(1).describe("Short scene title"),
  durationS: z.number().min(1).max(60).describe("Planned duration in seconds"),
  visualPrompt: z
    .string()
    .min(5)
    .describe("Description of the shot for the keyframe. Mention elements with @handle."),
  motionPrompt: z.string().default("").describe("What moves in the clip (action and camera movement)"),
  camera: z.string().default("").describe("Direction notes: framing, lens, movement"),
  voiceover: z.string().default("").describe("Spoken text in this scene, if any"),
  sfx: z.string().default("").describe("Desired sound effects, if needed"),
  shotType: z
    .enum(["product", "character", "vehicle", "action", "landscape", "packshot", "other"])
    .default("other")
    .describe("Shot type: decides the recommended model and the direction rules"),
  actionStart: z.string().default("").describe("First frame: who is there, where, in what position and what they are doing"),
  actionEnd: z.string().default("").describe("Last frame: how the action ends and where everyone is"),
  continuity: z
    .record(z.string(), z.string())
    .default({})
    .describe(
      "State at the END of the shot, only keys that hold or change here (e.g. {\"car.position\": \"right lane, 3 m before the left bend, nose downhill\", \"car.doors\": \"closed\", \"bag\": \"passenger seat\"}). Later scenes inherit it.",
    ),
  mustNot: z.array(z.string()).default([]).describe("Things that must not happen (e.g. 'the door does not close by itself')"),
  transition: z
    .enum(["cut", "match_cut", "continuous", "time_jump"])
    .default("cut")
    .describe("Entry from the previous scene. continuous = the camera keeps going: chain from the last frame"),
  screenDirection: z
    .enum(["left_to_right", "right_to_left", "toward_camera", "away_from_camera", "static"])
    .nullable()
    .default(null)
    .describe("Direction of the main movement on screen (180-degree rule)"),
  blocking: BlockingSchema.nullable()
    .default(null)
    .describe("Positions in screen coordinates in the first and last frame: required with 2+ characters or a key object"),
  acting: z
    .string()
    .default("")
    .describe(
      "Acting task for whoever reacts or performs: stage direction, motive, goal, obstacle, tactic with the gaze as an action. No emotion adjectives.",
    ),
  tags: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i))
    .default([])
    .describe("Location scopes of the scene (e.g. [\"road\"], [\"villa\"]): rules tagged with a scope apply only to scenes that carry it"),
  useGeography: z
    .boolean()
    .default(true)
    .describe("false if the scene is in a place different from the one described in geography (e.g. the villa in a film set on the road): geography and fixed rules do not enter its prompts"),
});

export const StoryboardSchema = z.object({
  logline: z.string().default("").describe("The idea of the video in one sentence"),
  scenes: z.array(SceneInputSchema).min(1).max(80),
});

export type SceneDraft = z.infer<typeof SceneInputSchema>;
export type Storyboard = z.infer<typeof StoryboardSchema>;
