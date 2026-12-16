# fisvideo-creator

Personal orchestrator for multi-scene videos. It keeps the elements (characters, objects, environments) in a local database, generates keyframes, clips and audio through CheaperInference (with fal as an optional fallback), and is driven from Claude via MCP.

See `docs/ARCHITECTURE.md` for the structure.

## Installation

```bash
npm install
cp .env.example .env     # then put CHEAPER_INFERENCE_API_KEY in the .env file
npm run seed             # imports the 10 elements from seed/elements.json
npm run cache-elements   # downloads the reference images into data/
npm run verify-models    # checks config/models.json against the CheaperInference catalog and the fal schemas
```

API keys go only in the `.env` file, which is ignored by git. Do not paste them in chat.

### Providers

- **CheaperInference** (default): `CHEAPER_INFERENCE_API_KEY`. One synchronous HTTP call per generation; the app keeps the call in the background and `check_generations` reads the result. Reference images are sent inline as data URLs. A generation in flight cannot be resumed if the process restarts: it is reported as failed and must be generated again.
- **fal** (optional fallback): `FAL_KEY`. The fal models are still listed in `config/models.json`; pick one with `model` or change the defaults. Video QA judges (`video-understanding`, `gemini-video`) still run on fal, because a clip does not fit in a CheaperInference request when sent inline.

### Upgrading from the Italian folder layout

Older installs used `data/progetti`, `data/elements`, `data/esportazioni` and `immagini`/`montaggio`/`bibbia.md` inside each project. The first start (or `npm run migrate-layout`) moves everything to the English layout, rewrites the paths stored in the database and keeps a database backup in `data/backup/<date>-before-english-layout/`. It is safe to run more than once.

## Connecting to Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fisvideo-creator": {
      "command": "npx",
      "args": ["tsx", "/Users/fiscet/Webapps/fisvideo-creator/apps/mcp/src/server.ts"]
    }
  }
}
```

Restart Claude Desktop. If `npx` is not found, use its absolute path (`which npx`).

## Typical use

1. `create_project` with brief, format, style, budget and per-scene cap (`sceneBudgetUsd`, $1.5-2 recommended for drafts). The project is born with the three documents (see "Project documents and prompt compiler") and its structured config.
2. Optional: `import_asset` to bring ready-made images, audio or video into the project (Mac files or URLs), with name, description and tags. `list_assets` lists and filters them, `update_asset` changes name, description and tags.
3. Project elements: `upsert_element` with `projectId` (rules in `rules`), or `copy_element` from the library or from another project. Check that the reference images do not contradict the rules: the model follows the image, not the text.
4. `update_project` with the location geography (driving side, lanes, direction of travel, slope, bends, landmarks) and the fixed rules of the place (`invariants`, e.g. "The car always stops in the right-hand lane"). Scenes in another place have `useGeography: false`. `list_rules` shows all the rules and the mandatory checks of a scene.
5. Claude writes the shot list and saves it with `save_storyboard`, mentioning elements with `@handle` and filling in the shot specification for every scene: `shotType`, `actionStart`, `actionEnd`, `continuity` (state at the end of the shot), `mustNot`, `transition`, `screenDirection`, `blocking` (positions by screen side at the start and at the end) and `acting` (acting task). One action per clip: a complex action is split into short shots with a cut on the action. The response already contains the direction review; `review_storyboard` repeats it after every edit.
6. `storyboard_grid`: a single image with all the scenes in order, to approve before spending on keyframes.
7. For each scene: `estimate_cost`, `generate` (keyframe), `check_generations`, `analyze` on the keyframe, `approve` only if the check passes. An unchecked keyframe cannot be used for a clip, except with an explicit `allowUncheckedStart` for tests.
8. Clips: `generate` first with `quality: "draft"` (HappyWan image-to-video 480p), then `"final"` (720p). The approved keyframe is the locked first frame. With a model never approved in the project, one test at a time is made (see below). `chainFromPrevious` for continuous transitions, `endAssetId` when the last frame matters (only for models with an end-frame field). `analyze` on every clip returns the judges' outcome and the contact sheet; after two consecutive approved clips, `check_cut`. Then voiceover and sfx.
9. `add_asset_to_element` to strengthen a character with a new reference image, `remove_element_image` to remove a view that confuses the model. Images can have view roles (`front`, `rear`, `side_right`, `three_quarter_rear`, `interior`, `detail`, `wide`): keyframes first pick the view that fits the shot and then complete with `primary`/`sheet`/`extra`.
10. `get_spend` for the cost summary (generations and checks).
11. `export_project` to copy the project into a self-contained folder (scenes with the approved assets, `storyboard.md`, `project.json`).

Where files end up: `data/projects/<project-name>/images|audio|video/`, named after the asset. The reference images of a project's elements live in `data/projects/<project-name>/elements/<handle>/`. The `data/` folder is created on the first run (`npm run seed`).

Try character consistency on a single scene first, then extend.

## Project documents and prompt compiler

Each project is described by three Markdown documents you write by hand and one structured config. Each fact lives in exactly one of them.

| Part | Where | What it holds | What it must not hold |
|---|---|---|---|
| **bible.md** | project folder | identity: concept, tone, visual style, characters, props, locations, brand, geography, permanent rules | scene-by-scene text, model settings, costs |
| **scenes.md** | project folder | the shot list, one `## S<n>.` section per scene: purpose, location, camera, starting positions, action, scene constraints, ending, audio | descriptions already in the bible |
| **generation_rules.md** | project folder, else the shared `config/generation_rules.md` | how the engine works: models and their limits, reference images, first/last frame, prompt rules, costs, approvals, pilot tests, quality control | anything specific to one project or scene |
| **project config** | database (`projects` table + `config_json`) | format, budget, per-scene cap, default image/video model, resolution, prompt limit, `promptSources` | prose |

The documents are plain prose: the code never parses meaning out of them. Read and edit them with `get_bible` / `update_bible` (argument `doc`: `bible`, `scenes` or `generation_rules`, optionally `section` = the heading). `get_project` shows the config; `update_project` (with `config`) changes it. Aspect ratio, budget and per-scene cap stay in their own columns; target duration and scene count are derived from the shot list, never stored. A hand-written `project_config.json` in the project folder can be imported once with `import_project_config` (it reports first, then applies; raising a budget still needs `userApproval`).

**How a prompt is compiled** (`prompt-compiler.ts`, deterministic: same inputs, same prompt, same trace; no model involved):

1. The scene's own fields (`visualPrompt`, `motionPrompt`, `camera`, `actionStart/End`, `mustNot`, blocking, continuity) are the base. The project's geography and fixed rules apply as before (`useGeography`, or the scene `tags` for rules scoped to a location).
2. `promptSources` in the config says which **sections of the documents** are prompt-bound, for which stage (keyframe/clip), scene scope (tags), elements, element kinds, shot types or models. Everything not listed (costs, approvals, checklists, history, brand rules about post-production) is never sent to a model.
3. Priority, strongest first: 1 permanent project rules · 2 scene constraints · 3 technical rules of the model · 4 style · 5 the user's `extraInstructions`. A lower level never overrides a higher one.
4. Repeated text is removed (paraphrases included) and the trace says where it was kept. Conflicts between levels are reported as warnings, never resolved silently.
5. If the prompt is over the limit (`clipPromptMaxChars`, default 700, `CLIP_PROMPT_MAX`), only non-fundamental sections go, weakest first; fundamental ones (levels 1-2) are never cut. If it is still over, `estimate_cost` warns and `generate` refuses (`prompt_over_limit`) unless `allowLongPrompt` is passed together with the user's words in `userApproval`. Over the model's own limit (`maxPromptChars`) it always refuses (`prompt_too_long`); nothing is ever truncated.

**What the judges read**: the project's fixed rules, the element rules, the house rules (`config/rules.json`), the geography and the scene specification, plus the document sections listed in `checkSources` (same selectors as `promptSources`: scope, elements, stage). Items that repeat a database rule are not repeated to the judge.

`estimate_cost` with `preview: true` returns all of this without spending: the final prompt, its length and limits, included sections with level and origin, dropped ones, removed duplicates, conflicts, the elements (with their rule counts) and reference images selected, which `promptSources` applied or why not, and what was deliberately not sent. The cost is the same one `estimate_cost` gives without preview. `lint_docs` checks the documents against each other, the shot list, the database and the config (missing sections, undocumented scenes, repeated instructions, budgets or limits in prose that differ from the config, Italian text in prompt-bound sections, Bible prohibitions that a scene contradicts).

**Adding a project**: `create_project` writes the skeletons of `bible.md` and `scenes.md` and sets `docsVersion: 2`; write the documents, create the elements, `save_storyboard`, then add `promptSources` only for the sections that must reach the models (the sentence of `generation_rules.md` that scenes with people end with, location rules for scoped scenes), and run `lint_docs`. Projects created before this keep working unchanged (auto-block bible, no document sections in prompts) until `docsVersion: 2` is set.

## Rules and checks for every video

Three levels, added together in every check:

- **House rules** (`config/rules.json`): apply to every video. Each rule is a sentence in English that can be verified by eye, with optional conditions (`targets`: keyframe, clip, cut; `shotTypes`; `elementKinds`; `keywords`; `hasBlocking`). Examples: no text, no extra people, anatomy, identity of characters and products, steering wheel side, lane, vehicle physics, plausible motion, continuity across cuts. To add a check to all future videos, add an entry to this file.
- **Element rules** (`rules` in `upsert_element`): follow the project's element.
- **Project rules** (`invariants` in `update_project`): apply to scenes with `useGeography` (default).

Element and project rules go into the keyframe prompts ("Hard rules, true in every frame"), not into the clip ones: the clip starts from the keyframe that already respects them. All three become numbered checks for the judges, who answer each one; a violated rule is a serious problem and fails the shot, even if the judge says pass. `review_storyboard` warns if the project has no fixed rules, or if a recurring element has no rules or only one reference image (the model may mirror it).

### Products that change state

If a product (element of kind prop) changes state in a scene (taken, moved, revealed), a clip with a model that sees only the first frame is blocked (`reference_required`): the model would invent the parts of the product it does not see. You need `endAssetId` with a last frame in which the product is correct (and a small movement), or split the action into shorter shots. A reference model (HappyWan or Seedance reference-to-video) sees the product photos but does not lock the first frame: it recomposes background and positions, so it is used only if the user explicitly chooses it. `allowNoProductReference` only for explicit tests. The product counts as "changed" if the scene mentions it with `@handle` in `motionPrompt` or `actionEnd`, or if a `continuity` change names it.

### Clip prompts

A clip prompt contains only what moves, in this order: hook to the first frame, `motionPrompt`, end (`actionEnd`), camera, `mustNot`, who is in frame, acting, short fixed prohibitions. At most 1,500 characters: no geography, fixed rules, continuity state or style note, which are already in the first frame. With reference models the hook is the first line ("Image 1 is the first frame...") with the model's syntax (`referenceLabel` in `config/models.json`: `@Image{n}` for Seedance, `Image {n}` for HappyWan), and at most two photos per element. Before 2026-12-14 prompts reached 11,000 characters and the models ignored almost all of them.

## Project elements

Every element belongs to a project: editing it does not touch the other projects. Elements without a project form the library (`npm run seed` fills it): an `@handle` the project does not have is copied from the library on first use, and from then on it belongs to the project. `copy_element` copies an element from the library or from another project; `list_elements` and `get_element` without `projectId` show the library. Migration 8 assigned every existing element to the projects that mention it (with one copy each if more than one).

## Spending and authorizations

- Project budget and per-scene cap (`sceneBudgetUsd`, keyframe + clip + checks). When a scene reaches the cap, generation stops (`scene_budget_exceeded`): rethink the shot instead of regenerating it.
- Raising or removing the budget and the cap, exceeding them (`allowOverBudget`) and approving against the judges (`overrideReason`) require `userApproval` with the user's exact words. Waivers are counted in `get_project` (`overrides`): if they grow, the method is not working.
- Pilot test: with a video model never approved in the project, only one clip at a time is generated (`pilot_required`), until the user approves one. A wrong test is deleted with `delete_asset`.
- The spending of the checks stays recorded even when the checked asset is deleted (migration 10).

## Requirements

- ffmpeg for contact sheets, clip chaining and cut checks: `brew install ffmpeg` (or `FFMPEG_PATH` in the `.env` file). Without ffmpeg the judges still work, but without a contact sheet.

## Commands

- `npm test`: tests with a fake provider, no network calls and no cost.
- `npm run typecheck`
- `npm run mcp`: starts the MCP server by hand (useful to see the errors).
- `npm run migrate-layout`: moves an old Italian-layout data folder to the English layout (also runs automatically at startup).

## Notes

- Prices with `verified: false` in `config/models.json` are estimates; those of the token-based judges are read from the response when available. The CheaperInference entries were written from its public catalog and have not been run end to end: run `npm run verify-models` and try one cheap generation of each kind before relying on them.
- The judges are wrong too (calibration of 2026-12-12: they find about 80% of the defects, mostly missing changes in the road geometry inside a clip). The contact sheet returned by `analyze` is there to check by eye.
