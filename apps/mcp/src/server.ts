import { readFile, stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { createStudio, StudioError, SceneInputSchema, ProjectConfigSchema, DOC_KINDS, type Generation, type QaReport, type Studio } from "@fisvideo/core";

/**
 * MCP adapter: no business logic here. Every tool calls the `Studio` service of
 * @fisvideo/core, the same one a future web interface will use.
 * Note: on stdio nothing is ever written to stdout, logs go to stderr.
 */

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

const json = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

async function run(fn: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const text = e instanceof StudioError ? `${e.code}: ${e.message}` : `Unexpected error: ${(e as Error).message}`;
    if (!(e instanceof StudioError)) console.error(e);
    return { content: [{ type: "text", text }], isError: true };
  }
}

const StageSchema = z.enum(["keyframe", "clip", "voiceover", "sfx"]);
const ReferenceRoleSchema = z.enum([
  "primary",
  "sheet",
  "extra",
  "front",
  "rear",
  "side",
  "side_right",
  "three_quarter_front",
  "three_quarter_rear",
  "top",
  "interior",
  "detail",
  "wide",
]);
const GenOptions = {
  model: z.string().optional().describe("Model id (see list_models). If omitted, the default for the stage is used."),
  quality: z.enum(["draft", "final"]).optional().describe("Clips only: draft = cheap model, final = quality model."),
  count: z.number().int().min(1).max(4).optional().describe("Number of variants to generate (default 1)."),
  voice: z.string().optional().describe("Voiceover only: voice to use."),
  referenceAssetIds: z.array(z.string()).optional().describe("Keyframe: additional image assets. Reference-to-video models (only if the user chooses them): image, video or audio assets as references."),
  startAssetId: z.string().optional().describe("Clips only: starting image asset, instead of the approved keyframe."),
  endAssetId: z.string().optional().describe("Clips only: image asset of the last frame (models with an end frame, e.g. happy-wan-i2v, h3-max-i2v). Required when a product changes state. Works for small movements: for big actions split the scene into shorter shots."),
  chainFromPrevious: z
    .boolean()
    .optional()
    .describe("Clips only: starts from the last frame of the approved clip of the previous scene. Use it with continuous transitions."),
  allowUncheckedStart: z
    .boolean()
    .optional()
    .describe("Clips only: explicitly allows starting from an image without a passing QA check. Use only for tests or references already verified outside the system."),
  extraInstructions: z
    .string()
    .optional()
    .describe("Keyframe and clip: extra instructions for this generation only. Lowest priority: the compiler reports any conflict with the project or scene rules instead of resolving it."),
  allowNoProductReference: z
    .boolean()
    .optional()
    .describe("Clips only: allows a model without references and without a last frame even if a product changes state in the scene. Only for explicit tests: the model will invent the parts of the product it does not see in the first frame."),
};

/** Working instructions sent to the client: the method that avoids spending on wrong clips. */
const INSTRUCTIONS = `FisVideoCreator produces multi-scene videos. Mandatory method, in this order:
1. Read the documents: the bible, the scenes and the generation_rules (get_bible with doc). Every decision by the user becomes a rule in the right document and section (update_bible with doc): no diary or history. Each fact lives in one place: identity in the bible, scene instructions in scenes, engine rules in generation_rules, numbers (budget, cap, models, limits) in the project config (update_project). Run lint_docs after editing them.
2. Elements: they belong to the project (upsert_element with projectId, list_elements with projectId; copy_element to reuse one). Before generating, check that every reference image respects the element's rules: a reference that contradicts them always wins over the text (e.g. sunglasses on the head in the sheet = double sunglasses in the clips).
3. Location geography and fixed rules (invariants) with update_project. They apply to scenes with useGeography true; a scene in another place has useGeography false.
4. Shot list (save_storyboard): a single action per clip. A complex action (a car starting while someone grabs an object) is split into 2-3 short shots with a cut on the action: no model handles it in a single take. motionPrompt describes only what moves, in a few lines; the movement rules of the scene (the car only goes forward, nobody enters the frame) go in mustNot. Fix the errors from review_storyboard; use storyboard_grid to have the user approve the sequence.
5. Keyframe: generate → analyze → look at the enlarged image yourself (driving side, badges, duplicated objects, scale, lane) → show it to the user. Approve only with a pass verdict; a waiver (overrideReason) is valid only with the user's exact words in userApproval.
6. Prompts are compiled by the code, not by you: estimate_cost with preview: true shows the final prompt, what went into it and why, the elements and reference images, and any conflict between instructions. Fix conflicts and warnings at the source (documents or scene), never by trimming. Clip: the default is image-to-video, with the approved keyframe as the locked first frame. Reference-to-video models recompose the scene: only if the user chooses them. If a product changes state, endAssetId (a correct last frame) and a small movement are needed. The clip prompt is short by construction (at most 1,500 characters): do not add rules.
7. Pilot test: with a model never approved in the project, generate ONE clip, check it (analyze + contact sheet that you look at yourself) and show it to the user. Only after their approval are the others generated.
8. Spending: only the user raises the budget and the per-scene cap (userApproval). If a scene reaches the cap, do not regenerate: rethink the shot and ask.
9. After two consecutive approved clips, run check_cut on the cut.
Do not show the user unchecked results. The judges are wrong in both directions: every flag they raise on a fixed rule must be verified by eye, not dismissed.`;

/** Compact view of a generation (without parameters and full prompts). */
const compactGen = (g: Generation) => ({
  id: g.id,
  assetId: g.assetId,
  sceneId: g.sceneId,
  stage: g.stage,
  model: g.modelId,
  status: g.status,
  costUsd: g.costUsd,
  outputPath: g.outputPath,
  error: g.error,
  warnings: Array.isArray(g.params.warnings) && g.params.warnings.length ? g.params.warnings : undefined,
});

/** Outcome of a check, with the contact sheet (or the two frames of the cut) as an image. */
async function qaResult(report: QaReport): Promise<ToolResult> {
  const out: ToolResult = { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
  if (report.imagePath) {
    try {
      const st = await stat(report.imagePath);
      if (st.size <= 4 * 1024 * 1024) {
        const mimeType = report.imagePath.endsWith(".png") ? "image/png" : "image/jpeg";
        out.content.push({ type: "image", data: (await readFile(report.imagePath)).toString("base64"), mimeType });
      }
    } catch {
      /* the file may be missing: the JSON remains */
    }
  }
  return out;
}

/** Small images as an image; the rest as a path (video and audio are not embedded). */
async function viewFile(absPath: string, mimeType: string, caption: string): Promise<ToolResult> {
  const MAX = 4 * 1024 * 1024;
  if (mimeType.startsWith("image/") && (await stat(absPath)).size <= MAX) {
    const data = (await readFile(absPath)).toString("base64");
    return { content: [{ type: "image", data, mimeType }, { type: "text", text: `${caption} · ${absPath}` }] };
  }
  return json({ path: absPath, mimeType, note: "File cannot be embedded here: open it from the given path." });
}

export function buildServer(studio: Studio): McpServer {
  const server = new McpServer({ name: "fisvideo-creator", version: "0.3.0" }, { instructions: INSTRUCTIONS });

  // ───────── Elements ─────────
  server.registerTool(
    "list_elements",
    {
      description:
        "Lists the elements (characters, objects, environments) of a project, or the library's without projectId. Each project has its own copies: editing them does not touch the other projects. In prompts they are mentioned with @handle; an @handle the project does not have is copied from the library on first use.",
      inputSchema: z.object({
        projectId: z.string().optional().describe("Project. If omitted: the library."),
        kind: z.enum(["character", "prop", "environment", "voice", "style"]).optional(),
      }),
    },
    ({ kind, projectId }) => run(() => json(studio.listElements(kind, projectId))),
  );
  server.registerTool(
    "get_element",
    {
      description: "Details of a project element (or of the library without projectId), with description, rules and images.",
      inputSchema: z.object({ handle: z.string(), projectId: z.string().optional() }),
    },
    ({ handle, projectId }) => run(() => json(studio.getElement(handle, projectId))),
  );
  server.registerTool(
    "copy_element",
    {
      description: "Copies an element (with its images) into the project: from the library, or from another project with fromProjectId.",
      inputSchema: z.object({ handle: z.string(), toProjectId: z.string(), fromProjectId: z.string().optional() }),
    },
    ({ handle, toProjectId, fromProjectId }) => run(() => json(studio.copyElement(handle, toProjectId, fromProjectId))),
  );
  server.registerTool(
    "upsert_element",
    {
      description: "Creates or updates an element. Images are public URLs; with cache_element_images they are downloaded locally. imageRoles assigns semantic views for the automatic selection of references based on the shot.",
      inputSchema: z.object({
        projectId: z.string().optional().describe("Project the element belongs to. If omitted, the element goes to the library (a template to copy into projects)."),
        handle: z.string().describe("Lowercase, with hyphens, e.g. nuvi-grande"),
        name: z.string(),
        kind: z.enum(["character", "prop", "environment", "voice", "style"]),
        description: z.string().describe("Look, rules and prohibitions (\"Never: ...\"). It is attached to the keyframe prompts."),
        voiceId: z.string().optional(),
        rules: z
          .array(z.string())
          .optional()
          .describe(
            "Fixed rules of the element, in English and verifiable by eye (e.g. for a car 'Left-hand drive: the steering wheel is on the LEFT seat'). They go into the prompts and the judges check them. If omitted, the saved ones are kept.",
          ),
        imageUrls: z.array(z.string()).optional(),
        imageRoles: z.array(ReferenceRoleSchema).optional().describe("Roles of the images in the same order as imageUrls, for example front, side_right, interior or detail."),
      }),
    },
    (a) =>
      run(() =>
        json(
          studio.upsertElement({
            projectId: a.projectId ?? null,
            handle: a.handle,
            name: a.name,
            kind: a.kind,
            description: a.description,
            voiceId: a.voiceId ?? null,
            rules: a.rules,
            images: a.imageUrls?.map((url, i) => ({ url, role: a.imageRoles?.[i] ?? (i === 0 ? "primary" : "extra") })),
          }),
        ),
      ),
  );
  server.registerTool(
    "list_rules",
    {
      description:
        "All the rules that apply to a project: house rules (config/rules.json, for every video), rules of the mentioned elements, fixed rules of the project. With sceneId it also returns the mandatory checks the judges will run on that scene.",
      inputSchema: z.object({
        projectId: z.string(),
        sceneId: z.string().optional(),
        target: z.enum(["keyframe", "clip", "cut"]).optional(),
      }),
    },
    ({ projectId, sceneId, target }) => run(() => json(studio.listRules(projectId, { sceneId, target }))),
  );
  server.registerTool(
    "import_seed_elements",
    {
      description: "Imports the elements from seed/elements.json (idempotent): into the library, or directly into the given project.",
      inputSchema: z.object({ projectId: z.string().optional() }),
    },
    ({ projectId }) => run(async () => json(await studio.importElements(undefined, projectId))),
  );
  server.registerTool(
    "cache_element_images",
    { description: "Downloads the elements' reference images locally, so they do not depend on external services.", inputSchema: z.object({}) },
    () => run(async () => json(await studio.cacheElementImages())),
  );

  // ───────── Models ─────────
  server.registerTool(
    "list_models",
    { description: "Configured models (config/models.json) with price and whether the price is verified.", inputSchema: z.object({ kind: z.enum(["image", "video", "speech", "sfx", "music"]).optional() }) },
    ({ kind }) =>
      run(() =>
        json({
          defaults: studio.models.config.defaults,
          routing: studio.models.config.routing,
          models: studio.models.list(kind).map((m) => ({
            id: m.id,
            label: m.label,
            kind: m.kind,
            endpoint: m.endpoint,
            endFrame: Boolean(m.input.endImage),
            subjects: Boolean(m.input.elements),
            maxPromptChars: m.maxPromptChars ?? null,
            pricing: m.pricing,
          })),
          judges: studio.models.listJudges().map((j) => ({ id: j.id, label: j.label, media: j.media, endpoint: j.endpoint, pricing: j.pricing })),
          qa: studio.models.config.qa,
        }),
      ),
  );

  // ───────── Projects and shot list ─────────
  server.registerTool(
    "create_project",
    {
      description: "Creates a video project. Set a budget in USD to get an automatic spending cap.",
      inputSchema: z.object({
        name: z.string(),
        brief: z.string().optional().describe("The idea of the video"),
        aspectRatio: z.string().optional().describe("E.g. 16:9, 9:16, 1:1"),
        styleNote: z.string().optional().describe("Visual style, added to every prompt"),
        budgetUsd: z.number().positive().optional(),
        sceneBudgetUsd: z.number().positive().optional().describe("Spending cap per single scene (keyframe + clip + checks). Recommended: $1.5-2 for a 480p draft."),
      }),
    },
    (a) => run(() => json(studio.createProject({ ...a, budgetUsd: a.budgetUsd ?? null, sceneBudgetUsd: a.sceneBudgetUsd ?? null }))),
  );
  server.registerTool(
    "update_project",
    {
      description:
        "Edits the project. geography is the location geography, valid for all scenes (driving side, lanes, direction of travel, slope, bends, landmarks, where things stop): it goes into every prompt and every check.",
      inputSchema: z.object({
        projectId: z.string(),
        name: z.string().optional(),
        brief: z.string().optional(),
        aspectRatio: z.string().optional(),
        styleNote: z.string().optional(),
        budgetUsd: z.number().positive().nullable().optional().describe("Raising or removing it requires userApproval."),
        sceneBudgetUsd: z.number().positive().nullable().optional().describe("Spending cap per scene. Raising or removing it requires userApproval."),
        geography: z.string().optional().describe("Applies to scenes with useGeography true (default)."),
        invariants: z
          .array(z.string())
          .optional()
          .describe(
            "Fixed rules of the place, written in English and verifiable by eye (e.g. 'The car always stops in the right-hand lane'). They go into the keyframe prompts of scenes with useGeography and the judges check them one by one. They do not go into clip prompts: the movement rules of a scene go in its mustNot.",
          ),
        config: ProjectConfigSchema.partial()
          .optional()
          .describe(
            "Structured settings, merged key by key (null removes a key): docsVersion 2 (use the three documents), defaultImageModel, defaultVideoModel, defaultResolution, clipPromptMaxChars, promptSources (which sections of the documents go into the prompts, for which scenes and stages), checkSources (which sections the quality judges read as rules).",
          ),
        userApproval: z
          .string()
          .optional()
          .describe("The user's exact words authorizing this waiver (e.g. \"yes, go over budget\"). Never invent or paraphrase them: without an explicit request from the user, do not use the waiver."),
      }),
    },
    ({ projectId, userApproval, ...patch }) => run(() => json(studio.updateProject(projectId, patch, { userApproval }))),
  );
  const DocSchema = z.enum(DOC_KINDS as ["bible", "scenes", "generation_rules"]).describe("bible = identity and permanent rules; scenes = the shot list scene by scene; generation_rules = how the engine works (project file, else the shared config/generation_rules.md).");
  server.registerTool(
    "get_bible",
    {
      description:
        "Reads one of the three project documents (default: the Bible). A project that uses them returns the hand-written Markdown exactly as it is; an older project returns its bible with the settings and elements block regenerated from the database. Read the Bible and the scenes at the start of a session; read generation_rules before generating.",
      inputSchema: z.object({ projectId: z.string(), doc: DocSchema.optional().describe("Default: bible.") }),
    },
    ({ projectId, doc }) => run(async () => ({ content: [{ type: "text", text: (await studio.getDoc(projectId, doc ?? "bible")).markdown }] })),
  );
  server.registerTool(
    "update_bible",
    {
      description:
        "Writes into one of the three project documents (default: the Bible). With section it updates only the section with that title, creating it if missing; mode replace overwrites, append adds at the end. Without section it replaces the whole document. Keep each fact in one document: permanent identity and rules in the bible, scene-specific instructions in scenes, engine rules in generation_rules. Budgets, formats and default models are not written here: use update_project (config).",
      inputSchema: z.object({
        projectId: z.string(),
        doc: DocSchema.optional().describe("Default: bible."),
        section: z.string().optional().describe("Section title, e.g. 'Brand identity' or 'S7. The dash for the handbag'."),
        content: z.string().min(1).describe("Markdown of the section (without the heading)."),
        mode: z.enum(["replace", "append"]).optional().describe("Default: replace."),
      }),
    },
    ({ projectId, doc, ...input }) => run(async () => json(await studio.updateDoc(projectId, doc ?? "bible", input))),
  );
  server.registerTool(
    "lint_docs",
    {
      description:
        "Checks the three project documents against each other, the shot list, the database and the project config: sections the prompt map points to that do not exist, scenes missing from scenes.md, instructions repeated across documents or repeating database rules, budgets or limits written in prose that differ from the config, prompt-bound text that is not in English, and Bible prohibitions that a scene contradicts. Reports only; nothing is changed.",
      inputSchema: z.object({ projectId: z.string() }),
    },
    ({ projectId }) => run(() => json(studio.lintDocs(projectId))),
  );
  server.registerTool(
    "import_project_config",
    {
      description:
        "Reads project_config.json from the project folder and applies it to the database (format, budget, per-scene cap, default models and resolution). Without apply it only reports what would change. The database stays the single source: the file is an import, not read again. Raising a budget or cap still requires userApproval.",
      inputSchema: z.object({
        projectId: z.string(),
        apply: z.boolean().optional().describe("Default false: report only."),
        userApproval: z.string().optional().describe("The user's exact words, only if the import raises the budget or the per-scene cap."),
      }),
    },
    ({ projectId, apply, userApproval }) => run(() => json(studio.importProjectConfig(projectId, { apply, userApproval }))),
  );
  server.registerTool("list_projects", { description: "Lists the projects.", inputSchema: z.object({}) }, () => run(() => json(studio.listProjects())));
  server.registerTool(
    "get_project",
    { description: "State of the project: scenes, state of each one, total duration, spending and remaining budget.", inputSchema: z.object({ projectId: z.string() }) },
    ({ projectId }) => run(() => json({ ...studio.getProjectSummary(projectId), config: studio.getConfig(projectId) })),
  );
  server.registerTool(
    "save_storyboard",
    {
      description:
        "Saves the shot list (replaces the existing scenes) and immediately returns the direction review. In prompts, mention elements with @handle: handles that do not exist are rejected. Fill in the shot specification for every scene (shotType, actionStart, actionEnd, continuity, mustNot, transition, screenDirection): it becomes the prompt and the yardstick of the checks.",
      inputSchema: z.object({
        projectId: z.string(),
        logline: z.string().optional(),
        scenes: z.array(SceneInputSchema).min(1),
      }),
    },
    ({ projectId, logline, scenes }) =>
      run(() => {
        const summary = studio.saveStoryboard(projectId, { logline: logline ?? "", scenes });
        return json({ summary, review: studio.reviewStoryboard(projectId) });
      }),
  );
  server.registerTool(
    "storyboard_grid",
    {
      description:
        "Cheap animatic: generates a single grid image with one panel per scene, in order, with characters and locations locked by the elements' images. It costs as much as one image: have the user approve it before the keyframes. Returns the id immediately: check with check_generations.",
      inputSchema: z.object({
        projectId: z.string(),
        sceneIds: z.array(z.string()).optional().describe("Default: all scenes."),
        model: z.string().optional(),
        maxCostUsd: z.number().positive().optional(),
      }),
    },
    ({ projectId, ...opts }) => run(async () => json((await studio.storyboardGrid(projectId, opts)).map(compactGen))),
  );
  server.registerTool(
    "review_storyboard",
    {
      description:
        "Direction review of the shot list, without spending: missing data, actions that models get wrong (walking backwards, POV shots, cars without a driver, grabbing objects, falls), undescribed state changes, flips of the screen direction, plus the initial and final continuity state of every scene. Run it before generating.",
      inputSchema: z.object({ projectId: z.string() }),
    },
    ({ projectId }) => run(() => json(studio.reviewStoryboard(projectId))),
  );
  server.registerTool(
    "update_scene",
    {
      description: "Edits a scene (text, duration, direction). It does not delete generations already made.",
      inputSchema: z.object({
        sceneId: z.string(),
        title: z.string().optional(),
        durationS: z.number().min(1).max(60).optional(),
        visualPrompt: z.string().optional(),
        motionPrompt: z.string().optional(),
        camera: z.string().optional(),
        voiceover: z.string().optional(),
        sfx: z.string().optional(),
        shotType: SceneInputSchema.shape.shotType.unwrap().optional(),
        actionStart: z.string().optional(),
        actionEnd: z.string().optional(),
        continuity: z.record(z.string(), z.string()).optional().describe("Replaces the end-of-shot state of this scene."),
        mustNot: z.array(z.string()).optional(),
        transition: SceneInputSchema.shape.transition.unwrap().optional(),
        screenDirection: SceneInputSchema.shape.screenDirection.unwrap().optional(),
        blocking: SceneInputSchema.shape.blocking.unwrap().optional().describe("Replaces the scene's blocking (null to remove it)."),
        acting: z.string().optional(),
        useGeography: z.boolean().optional().describe("false for a scene in a place different from the project geography: no geography or fixed rules in its prompts and checks."),
      }),
    },
    ({ sceneId, ...patch }) => run(() => json(studio.updateScene(sceneId, patch))),
  );

  // ───────── Generation ─────────
  server.registerTool(
    "generate_image",
    {
      description:
        "Generates a free image, outside the shot list. Two uses: 1) targeted retouching of an asset: pass it first in referenceAssetIds and write only the change (e.g. 'Keep everything identical, only remove the badge on the hood'); 2) reference images for elements (character sheet, object from several sides), to link afterwards with add_asset_to_element. The prompt goes to the model as is: no element descriptions and no style note (unless includeStyle). Returns the ids immediately: check with check_generations.",
      inputSchema: z.object({
        projectId: z.string(),
        prompt: z.string().min(5),
        referenceAssetIds: z.array(z.string()).optional().describe("Project image assets to use as references, in order (the first is the image to retouch)."),
        elementHandles: z.array(z.string()).optional().describe("Elements whose reference images to attach (the images only, not the description)."),
        count: z.number().int().min(1).max(4).optional(),
        aspectRatio: z.string().optional().describe("Default: project format. E.g. 1:1 or 16:9 for reference sheets."),
        includeStyle: z.boolean().optional().describe("Adds the project's style note to the prompt."),
        sceneId: z.string().optional().describe("Links the result to a scene (e.g. a retouched keyframe to approve)."),
        name: z.string().optional().describe("Name of the resulting asset."),
        model: z.string().optional(),
        maxCostUsd: z.number().positive().optional(),
        allowOverBudget: z.boolean().optional().describe("Only on the user's explicit request, with userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("The user's exact words authorizing this waiver (e.g. \"yes, go over budget\"). Never invent or paraphrase them: without an explicit request from the user, do not use the waiver."),
      }),
    },
    ({ projectId, ...input }) => run(async () => json((await studio.generateImage(projectId, input)).map(compactGen))),
  );
  server.registerTool(
    "estimate_cost",
    {
      description:
        "Estimates the cost of a generation WITHOUT sending it and flags whether the model's price is unverified. Call it before generate. With preview: true (keyframe and clip) it also returns the compiled prompt exactly as it would be sent: length against the limits, which sections of the project documents and which scene fields went in (and why), what was left out, duplicates removed, conflicts between instructions, the elements and the reference images selected. Spends nothing.",
      inputSchema: z.object({ sceneId: z.string(), stage: StageSchema, preview: z.boolean().optional().describe("Return the full compiled-prompt report."), ...GenOptions }),
    },
    ({ sceneId, stage, preview, ...opts }) =>
      run(async () => json(preview ? await studio.previewPrompt(sceneId, stage, opts) : await studio.estimate(sceneId, stage, opts))),
  );
  server.registerTool(
    "generate",
    {
      description:
        "Sends a generation (keyframe, clip, voiceover or sfx) and immediately returns the ids: the work continues in the background. Check with check_generations. It respects the project budget, the per-scene cap and maxCostUsd. Clip: the default is image-to-video (the approved keyframe is the locked first frame); with a model never approved in the project, only one test at a time is made until the user approves one.",
      inputSchema: z.object({
        sceneId: z.string(),
        stage: StageSchema,
        ...GenOptions,
        maxCostUsd: z.number().positive().optional().describe("Spending cap for this call."),
        allowLongPrompt: z
          .boolean()
          .optional()
          .describe("Clips: send a compiled prompt that is longer than the project's limit (700 characters by default) even though the compiler could not shorten it. Only on the user's explicit request, with their words in userApproval. Otherwise shorten the scene text or split the shot."),
        allowOverBudget: z.boolean().optional().describe("Allows exceeding the project budget or the scene cap. Only on the user's explicit request, with userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("The user's exact words authorizing this waiver (e.g. \"yes, go over budget\"). Never invent or paraphrase them: without an explicit request from the user, do not use the waiver."),
      }),
    },
    ({ sceneId, stage, ...opts }) => run(async () => json((await studio.generate(sceneId, stage, opts)).map(compactGen))),
  );
  server.registerTool(
    "check_generations",
    {
      description: "Polls the provider for the generations in progress, downloads the results locally and updates status and cost. It can wait up to waitSeconds (max 15).",
      inputSchema: z.object({
        ids: z.array(z.string()).optional(),
        projectId: z.string().optional(),
        sceneId: z.string().optional(),
        waitSeconds: z.number().min(0).max(15).optional(),
        verbose: z.boolean().optional().describe("Includes full prompts and parameters (default: compact view)."),
      }),
    },
    ({ ids, projectId, sceneId, waitSeconds, verbose }) =>
      run(async () => {
        if (!ids?.length && !projectId && !sceneId) throw new StudioError("invalid_input", "Give ids, projectId or sceneId.");
        const gens = ids?.length && waitSeconds ? await studio.waitFor(ids, waitSeconds) : await studio.refresh({ ids, projectId, sceneId });
        return json(verbose ? gens : gens.map(compactGen));
      }),
  );
  server.registerTool(
    "approve",
    {
      description:
        "Picks the asset of a scene for a stage (keyframe, clip, voiceover, sfx). Accepts a generated or uploaded asset, or a successful generation. The approved keyframe is the starting point of the clip. Keyframes and clips rejected by the quality check are refused: the waiver (overrideReason) is valid only with the user's words in userApproval, after they have seen the image or the contact sheet.",
      inputSchema: z.object({
        sceneId: z.string(),
        stage: StageSchema,
        assetId: z.string().describe("Id of the asset (or of a successful generation)."),
        overrideReason: z.string().optional().describe("Justified waiver of a failed check. Requires userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("The user's exact words authorizing this waiver (e.g. \"yes, go over budget\"). Never invent or paraphrase them: without an explicit request from the user, do not use the waiver."),
      }),
    },
    ({ sceneId, stage, assetId, overrideReason, userApproval }) =>
      run(() => {
        const scene = studio.approve(sceneId, stage, assetId, { overrideReason, userApproval });
        const approvedId = stage === "keyframe" ? scene.approvedKeyframeId : stage === "clip" ? scene.approvedClipId : null;
        const qa = approvedId ? studio.qaStatus(approvedId) : null;
        const warning = qa?.verdict === "none" ? "Approved without a quality check: analyze is mandatory before using it as the starting point of a clip." : undefined;
        return json({ scene, qa, ...(warning ? { warning } : {}) });
      }),
  );

  // ───────── Quality checks ─────────
  server.registerTool(
    "analyze",
    {
      description:
        "Quality check of a keyframe (image) or a clip (video) with the configured judge models: the intent, the continuity state and the prohibitions come from the shot list. For clips it also returns the contact sheet (2 frames per second) to check by eye. Waits up to waitSeconds; if that is not enough, use check_qa.",
      inputSchema: z.object({
        assetId: z.string().describe("Asset or successful generation to check."),
        sceneId: z.string().optional().describe("Only if the scene cannot be derived from the asset."),
        judges: z.array(z.string()).optional().describe("Judges to use (default: qa in config/models.json)."),
        waitSeconds: z.number().min(0).max(90).optional().describe("Default 40."),
      }),
    },
    (a) => run(async () => qaResult(await studio.analyze(a))),
  );
  server.registerTool(
    "check_qa",
    {
      description: "Outcome of a quality check (by batchId or the latest check of an asset), updating the judges still running.",
      inputSchema: z.object({ batchId: z.string().optional(), assetId: z.string().optional(), waitSeconds: z.number().min(0).max(60).optional() }),
    },
    (a) => run(async () => qaResult(await studio.checkQa(a))),
  );
  server.registerTool(
    "check_cut",
    {
      description:
        "Checks the cut between the given scene and the previous one: the last frame of the clip approved before against the first frame of the clip approved after (positions, orientation, doors, objects, geography, screen direction). Returns the two frames side by side. Requires ffmpeg.",
      inputSchema: z.object({ sceneId: z.string().describe("Scene that follows the cut."), judges: z.array(z.string()).optional(), waitSeconds: z.number().min(0).max(90).optional() }),
    },
    (a) => run(async () => qaResult(await studio.checkCut(a))),
  );
  server.registerTool(
    "extract_frame",
    {
      description: "Extracts a frame from a clip (first, last or an instant in seconds) and saves it as an image asset: useful to chain clips or retouch the last frame. Requires ffmpeg.",
      inputSchema: z.object({ assetId: z.string(), at: z.union([z.enum(["first", "last"]), z.number().min(0)]).optional().describe("Default: last.") }),
    },
    ({ assetId, at }) => run(async () => json(await studio.extractFrame(assetId, at ?? "last"))),
  );
  server.registerTool(
    "get_spend",
    { description: "Project spending, budget and remainder, with the detail of the generations.", inputSchema: z.object({ projectId: z.string() }) },
    ({ projectId }) =>
      run(() => {
        const s = studio.getProjectSummary(projectId);
        return json({
          spentUsd: s.spentUsd,
          budgetUsd: s.project.budgetUsd,
          remainingUsd: s.remainingUsd,
          generations: studio.listGenerations({ projectId }).map((g) => ({ id: g.id, assetId: g.assetId, sceneId: g.sceneId, stage: g.stage, model: g.modelId, status: g.status, costUsd: g.costUsd })),
        });
      }),
  );
  server.registerTool(
    "view_generation",
    {
      description: "Shows the result of a completed generation. Images are returned as an image; video and audio as the path of the local file.",
      inputSchema: z.object({ generationId: z.string() }),
    },
    ({ generationId }) =>
      run(async () => {
        const { generation, absPath, mimeType } = studio.getMedia(generationId);
        if (!absPath || !mimeType) {
          return json({ status: generation.status, outputUrl: generation.outputUrl, error: generation.error, note: "No local file: use check_generations." });
        }
        return viewFile(absPath, mimeType, `${generation.id} (${generation.modelId}), asset ${generation.assetId ?? "-"}`);
      }),
  );

  // ───────── Project assets ─────────
  const AssetKindSchema = z.enum(["image", "audio", "video"]);
  server.registerTool(
    "list_assets",
    {
      description: "Lists the assets of a project (images, audio, video; uploaded or generated) with name, description and tags. Optional filters.",
      inputSchema: z.object({
        projectId: z.string(),
        kind: AssetKindSchema.optional(),
        source: z.enum(["upload", "generated"]).optional(),
        tag: z.string().optional(),
        query: z.string().optional().describe("Text searched in name, description and tags."),
      }),
    },
    (a) => run(() => json(studio.listAssets(a))),
  );
  server.registerTool(
    "get_asset",
    { description: "Details of an asset, with the originating generation (prompt, model, cost) if it was generated.", inputSchema: z.object({ assetId: z.string() }) },
    ({ assetId }) =>
      run(() => {
        const asset = studio.getAsset(assetId);
        const generation = asset.generationId ? studio.getMedia(asset.generationId).generation : null;
        return json({ asset, generation: generation && { id: generation.id, stage: generation.stage, model: generation.modelId, prompt: generation.prompt, costUsd: generation.costUsd, status: generation.status } });
      }),
  );
  server.registerTool(
    "import_asset",
    {
      description:
        "Adds an existing image, audio or video to the project, from a file on the computer (absolute path or with ~) or from a URL. The file is copied into the data folder. The type is derived from the file.",
      inputSchema: z.object({
        projectId: z.string(),
        source: z.string().describe("File path or http(s) URL."),
        name: z.string().optional().describe("If omitted, the file name is used."),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        kind: AssetKindSchema.optional().describe("Only if the type cannot be derived from the file."),
      }),
    },
    (a) => run(async () => json(await studio.importAsset(a))),
  );
  server.registerTool(
    "update_asset",
    {
      description: "Changes the name, description or tags of an asset. The given tags replace the existing ones. If the name changes, the file on disk is renamed too.",
      inputSchema: z.object({ assetId: z.string(), name: z.string().optional(), description: z.string().optional(), tags: z.array(z.string()).optional() }),
    },
    ({ assetId, ...patch }) => run(async () => json(await studio.updateAsset(assetId, patch))),
  );
  server.registerTool(
    "delete_asset",
    {
      description:
        "Removes an asset from the project and from the scene approvals. The uploaded file is deleted from disk and cannot be recovered; the file of a generated asset stays (it belongs to the generation). Ask the user for confirmation before using it.",
      inputSchema: z.object({ assetId: z.string() }),
      annotations: { destructiveHint: true },
    },
    ({ assetId }) => run(async () => json(await studio.deleteAsset(assetId))),
  );
  server.registerTool(
    "remove_element_image",
    {
      description: "Removes a reference image from an element (e.g. a wrong view that confuses the model). The image id is read with get_element.",
      inputSchema: z.object({ handle: z.string(), imageId: z.string() }),
      annotations: { destructiveHint: true },
    },
    ({ handle, imageId }) => run(() => json(studio.removeElementImage(handle, imageId))),
  );
  server.registerTool(
    "update_element_image_role",
    {
      description: "Assigns a view role to an existing reference for automatic selection based on the shot.",
      inputSchema: z.object({ handle: z.string(), imageId: z.string(), role: ReferenceRoleSchema }),
    },
    ({ handle, imageId, role }) => run(() => json(studio.updateElementImageRole(handle, imageId, role))),
  );
  server.registerTool(
    "add_asset_to_element",
    {
      description: "Adds a project image as a reference of an element (the file is copied). Useful to improve a character's consistency with a new view.",
      inputSchema: z.object({ handle: z.string(), assetId: z.string(), role: ReferenceRoleSchema.optional() }),
    },
    ({ handle, assetId, role }) => run(async () => json(await studio.addAssetToElement(handle, assetId, role))),
  );
  server.registerTool(
    "export_project",
    {
      description:
        "Copies the project into a self-contained folder: one subfolder per scene with the approved assets, a readable storyboard.md and project.json with metadata and costs. With includeAll it also copies the unapproved assets. It deletes and moves nothing.",
      inputSchema: z.object({
        projectId: z.string(),
        destDir: z.string().optional().describe("Folder in which to create the export (absolute path or with ~). Default: data/exports."),
        includeAll: z.boolean().optional(),
      }),
    },
    ({ projectId, ...opts }) => run(async () => json(await studio.exportProject(projectId, opts))),
  );
  server.registerTool(
    "view_asset",
    {
      description: "Shows an asset. Images (up to 4 MB) are returned as an image; video, audio and large files as a local path.",
      inputSchema: z.object({ assetId: z.string() }),
    },
    ({ assetId }) =>
      run(async () => {
        const { asset, absPath, mimeType } = studio.getAssetMedia(assetId);
        if (!absPath || !mimeType) return json({ asset, note: "No local file: if it is a generation, use check_generations." });
        return viewFile(absPath, mimeType, `${asset.name} (${asset.kind}) · ${asset.id}`);
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const studio = createStudio();
  const server = buildServer(studio);
  await server.connect(new StdioServerTransport());
  console.error("[fisvideo-creator] MCP server ready on stdio");
}

// Start only when run directly (not when imported in tests).
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
