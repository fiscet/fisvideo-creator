# Architecture

Goal: a personal orchestrator for multi-scene videos, driven from Claude via MCP, with a structure that allows adding a graphical interface later without touching the logic.

## Layers

```
apps/mcp          MCP adapter (today)
apps/web          web interface (future, not created yet)
      \          /
       packages/core        logic, data, providers
```

- `packages/core` holds everything that matters: domain, SQLite database, model registry, providers (CheaperInference, fal, mock), prompt compiler, budget control and the `Studio` class.
- `Studio` (`packages/core/src/studio.ts`) is the only entry point. Every adapter calls its methods and contains no business rules.
- `apps/mcp` translates the `Studio` methods into MCP tools. It is thin on purpose: if a tool becomes complicated, the logic should move into `Studio`.
- `apps/web` (future): a Next.js app can import `@fisvideo/core`, call `createStudio()` in routes or server actions and listen to the `generation` event emitted by `Studio` to update the UI. The methods return serializable data, ready to be displayed.

## Assets

An asset is a project file: image, audio or video, with name, description and tags.

- **Uploaded**: `import_asset` copies a file from the computer (or downloads a URL) into `data/projects/<project>/images|audio|video/`.
- **Generated**: when a generation succeeds, `Studio` creates the asset (automatic name like "S2 keyframe 3", tag with the stage) and links it to the generation, which keeps prompt, model and cost. `parentAssetId` says which asset it derives from (the keyframe of a clip, the first reference of a keyframe).
- **Use**: a scene picks its assets with `approve` (keyframe and clip, but also voiceover and effects); a keyframe can use other assets as references (`referenceAssetIds`); a clip can start from any asset (`startAssetId`); an image can become a reference of an element (`add_asset_to_element`, the file is copied).
- **Deletion**: `delete_asset` removes the asset and the approvals. The uploaded file is deleted, the generated one stays because it belongs to the generation.

Generations remain the technical record (status, provider request, cost); assets are what the user sees and organizes.

## Production flow

1. **Elements**: characters, objects and environments with description, rules ("Never: ...") and reference images. They are mentioned in prompts with `@handle`.
2. **Shot list**: scenes with visual prompt, motion, direction, voiceover, sfx. Claude (or anyone) saves it with `save_storyboard`; `@handle`s that do not exist are rejected.
3. **Keyframe**: the compiler replaces `@handle` with the names, adds the element sheets and attaches the reference images to the image-edit model.
4. **Approval**: the best keyframe is picked (generated or uploaded). This is where character consistency is checked before spending on videos.
5. **Clip**: image-to-video starting from the approved keyframe. Cheap draft or final version.
6. **Audio**: voiceover and sound effects per scene.
7. **Editing**: not implemented yet (see below).

## Direction and quality checks

The harness exists so that money is not spent on wrong clips. The rules live in the code, not in the memory of whoever uses it.

- **Location geography** (`projects.geography`, tool `update_project`): driving side, lanes, direction of travel, slope, bends, landmarks. It goes into every prompt and every check.
- **Rules** (`rules.ts`): house rules in `config/rules.json` (valid for every video, filtered by stage, shot type, element kind, keywords, blocking), element rules (`elements.rules_json`) and project rules (`projects.invariants_json`). `promptRules` puts the element and project ones into the prompts; `checkRules` hands the judges all the applicable ones as numbered checks; `parseJudgeOutput` turns every `checks[].ok = false` into a serious problem (`invariant`). `review_storyboard` flags a project without rules, recurring elements without rules or with a single view.
- **Shot specification** per scene: `shotType`, `actionStart` (first frame), `actionEnd` (last frame), `continuity` (state at the END of the shot, key → value), `mustNot`, `transition`, `screenDirection`. The starting state of a scene is the final state of the previous one (`shotStates` in `direction.ts`).
- **Compiled prompts** (`keyframeSections`, `clipSections`): the keyframe receives the starting state and what the first frame shows; the clip receives start, end, the only allowed changes (from → to), what stays still, the prohibitions, the geography and the direction. If the model has a length limit (`maxPromptChars`), the least important sections are dropped first.
- **Direction review** (`reviewStoryboard`, tool `review_storyboard`, also run by `save_storyboard`): missing data, actions that models get wrong (`RISK_RULES`: walking backwards, POV shots, cars without a driver, unfixed doors, grabbing objects, falls, text), undescribed state changes, too many actions per clip, flips of the screen direction, a suggestion to chain continuous transitions.
- **Blocking in screen coordinates** (`blocking`: for every character the viewer's side, depth, posture, what they hold and where they look, at the start and at the end): it becomes the "In frame only" and "Blocking in viewer coordinates" lines of the prompt, it is compared across cuts (side jumps, objects in hand that change) and it is required with two or more characters.
- **Acting task** (`acting`): goal and tactic, the gaze as an action (from the method of the higgsfield-acting-director skill); it goes into the clip prompt and the check.
- **Fixed prohibitions** at the end of every clip: no text or logos, no extra people, no music, nothing that appears or disappears without a cause.
- **Product fidelity**: the judges check the elements of kind prop mentioned in the scene (in the clip at the first, middle and last frame); the image judge also receives their reference image.
- **Storyboard grid** (`storyboard_grid`): a single image with one panel per scene, to approve before the keyframes.
- **Routing by shot type** (`routing` in `config/models.json`): model given by hand > routing by `shotType` > default.
- **Judges** (`judges` and `qa` in `config/models.json`, `qa.ts`): vision models that compare the result with the scene specification (never an intent written by hand). Defaults: `ci-gemini-image` on keyframes, `video-understanding` + `gemini-video` on clips (fal: a clip does not fit in a CheaperInference request), `ci-gemini-image` on cuts. One judge that fails the shot (or a medium or high severity problem) is enough to fail it. Every outcome is saved in the `reviews` table and its cost counts in the spending.
- **Gates**: `approve` rejects keyframes and clips that failed (or whose check is still running) unless `overrideReason` is given, recorded as a waiver; a clip does not start from a failed keyframe.
- **Frames** (`frames.ts`, needs ffmpeg): a contact sheet at 2 frames per second with timestamps for every checked clip, `extract_frame` to chain (`chainFromPrevious`), `check_cut` to compare the last and first frame at cuts.
- **End frame** (`endAssetId`) and **subjects** for the models that support them (`input.endImage`, `input.elements`: Kling mentions subjects as `@Element1`).

The working instructions for the assistant are in the MCP server (`INSTRUCTIONS` in `apps/mcp/src/server.ts`): they reach the client at every connection.

## Project documents and the prompt compiler

- **Documents** (`project-docs.ts`, `markdown-doc.ts`): `bible.md`, `scenes.md`, `generation_rules.md` per project (the last falls back to `config/generation_rules.md`). Plain Markdown split by heading; no meaning is parsed from the prose.
- **Config** (`project-config.ts`, `projects.config_json`, migration 11): `docsVersion`, `defaultImageModel`, `defaultVideoModel`, `defaultResolution`, `clipPromptMaxChars` and `promptSources` (the map from document sections to prompts). `configView` adds what is derived (duration, scene count) and the columns that already exist (format, budget, per-scene cap). Scenes got `tags` (location scopes). `config-import.ts` imports a hand-written `project_config.json` once.
- **Compiler** (`prompt-compiler.ts`): pure function. Input: the scene sections built by `direction.ts` (unchanged), the document units selected by `selectUnits`, extra user instructions, the render function and the limits. Output: the prompt plus a trace (included/dropped/duplicates/conflicts/warnings/errors). `Studio.prepare` calls it for keyframes and clips; `Studio.previewPrompt` exposes the trace (`estimate_cost` with `preview`). Costs, budgets, per-scene caps, `userApproval` and pilot tests are untouched: they act on the same `Prepared` object after compilation, and an `errors` entry makes `generate` refuse (`prompt_too_long`).
- **Text analysis** (`text-analysis.ts`): duplicate detection (overlap of content words) and a deliberately conservative conflict detector (same sentence topic, negation-aware). It reports; it never edits.
- **Lint** (`doc-lint.ts`): documents against each other, the shot list, the database and the config.
- **Compatibility**: a project without `docsVersion: 2` keeps the previous bible (regenerated auto block) and gets no document sections in prompts. The old silent `slice` of an over-long prompt is gone: it is reported instead.

## Asynchronous generations

`generate` sends the request to the provider, saves `request_id` in the database and answers immediately. `check_generations` polls the provider, downloads the file into the project folder and updates status and cost.

- **fal** has a real queue: if the process restarts, the generations in progress resume from the database.
- **CheaperInference** answers in a single HTTP call that stays open until the result is ready (up to about 800 s). `CheaperInferenceProvider` runs that call in the background and keeps its outcome in memory under a local request id; `poll` reads it. If the process restarts while a call is open, the generation is reported as failed ("request lost") and must be generated again. Binary results (audio) and base64 images are written to a temporary file and downloaded from there like any other URL.

## Budget

- Every project can have a `budgetUsd`. `generate` rejects requests that would exceed it (estimate + spent).
- `maxCostUsd` caps a single call.
- Failed generations cost 0 and do not count in the spending.
- Prices are in `config/models.json`, with the `verified` field. Those with `verified: false` are estimates to compare with the model page.

## Adding a model or a provider

- New CheaperInference model: add an entry to `config/models.json` with `provider: "cheaperinference"`, `endpoint` set to the API path (`/v1/images/edits`, `/v1/videos/generations`, `/v1/audio/speech`), the model name in `input.fixed.model`, the field mapping and the path of the URL in the output. Then `npm run verify-models` checks it against the public catalog.
- New fal model: add an entry with `provider: "fal"`, the fal endpoint, the field mapping and the path of the URL in the output. Then `npm run verify-models`.
- New provider (WaveSpeed, Replicate, official APIs): implement `MediaProvider` (`submit`, `poll`, `upload`, `submitRaw`, `pollRaw`) in `packages/core/src/providers/`, register it in `createStudio`, extend the `provider` enum in `models.ts` and set `provider` in the model entries.

## Data

Everything in `data/` (ignored by git, created on the first run). The folder can be changed with `STUDIO_DATA_DIR`.

```
data/
  studio.db
  backup/                             database copies made by migrations
  library/elements/<handle>/          images of library elements (no project)
  projects/
    <project-name>/
      elements/<handle>/              reference images of the project's elements
      images/ audio/ video/           files named after the asset (s2-keyframe-3.png)
      qa/                             contact sheets of the checks
      bible.md scenes.md              project documents (generation_rules.md optional)
      project_config.json             optional, imported once into the database
  exports/<project-name>-<date>/
    scene-01-<title>/                 approved assets: keyframe, clip, voice, effects
    storyboard.md  bible.md  project.json
```

- The project folder name is derived from the name at creation and then stays stable (renaming the project does not move it). If two names collide, `-2`, `-3` is added. `elements` is reserved for the shared element images.
- Renaming an asset renames the file too and updates the path of the linked generation.
- The database keeps paths relative to `data/`, so the whole folder can be moved.
- `export_project` copies, it does not move: it can be repeated (every export has date and time in its name). With `includeAll` it also copies the unapproved assets.
- Older installs used Italian folder names (`progetti`, `esportazioni`, `immagini`, `montaggio`, `bibbia.md`) and `data/elements`. `migrateDataLayout` (`layout.ts`, run by `createStudio` and by `npm run migrate-layout`) renames them, rewrites the stored paths and translates the bible headings, after taking a database backup.

## Not done yet

- Final editing (Remotion or ffmpeg) with voiceover, effects and music. The approved assets per scene are already its natural input.
- Duration and previews of the assets (today only the MIME type is saved).
- Music (no model configured) and editing to the beat of the music.
- Benchmark of video models per shot type (the routing is ready, the choices have to be measured).
- Web interface.
