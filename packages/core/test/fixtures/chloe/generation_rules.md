# GENERATION RULES: FISVIDEO CREATOR

## 1. General principles

These rules define how the AI generation system must operate.

They apply across projects unless explicitly overridden by a project-specific configuration or an authorised user decision.

The system must prioritise:

- Visual consistency.
- Faithfulness to reference images.
- Continuity between scenes.
- Predictable generation costs.
- Reproducible prompts.
- Explicit user approval for financial decisions.

Technical instructions for the MCP system must not be confused with creative instructions sent to image or video models.

## 2. Keyframe generation

### Default model

**Nano Banana 3 Edit**

Use the project's reference images and elements when generating keyframes.

Do not use Nano Banana 2 for this project: it tends to introduce unwanted badges on the car and lettering on the handbag.

### Generating new images

When generating an image from scratch:

- Use the grey canvas as the reference.
- Include all relevant element references.
- Apply the appropriate project and scene constraints.

### Editing existing images

When modifying an existing keyframe:

1. Pass the original image as the first reference.
2. Use a short, specific instruction describing only the required change.
3. Preserve everything else.

Preferred instruction pattern:

"Keep everything identical, only..."

Never use the complete scene prompt for a minor correction. This can cause the model to recreate the whole image instead of making the requested change.

### Keyframe validation

Every modified image must be checked visually.

When appropriate, compare the original and modified images pixel by pixel.

A result that looks almost identical to the original does not prove that the requested correction was successful.

Reject modifications that introduce unwanted changes to:

- Characters.
- Props.
- Colours.
- Shapes.
- Proportions.
- Background.
- Camera composition.

## 3. Video generation

### Default model

**HappyWan image-to-video**

- Resolution: 480p.
- Used for drafts and final clips.
- Upscaling is performed during editing.
- Approved keyframe is always the first frame.
- Clip duration must be expressed in whole seconds.

### First-frame and last-frame behaviour

The first frame is the approved visual starting point and must be preserved.

First and last frames are effective primarily for small movements.

Important limitations:

- Identical first and last frames tend to produce a static clip.
- Large positional differences can cause unnatural movement or sliding.
- Do not use first/last-frame constraints to force large movements that the model cannot reproduce reliably.

Choose the generation strategy according to the actual movement required.

### Model-specific limitations

**Kling**

- Do not use for scenes containing the handbag.
- It tends to deform the handbag during movement.

**HappyWan reference-to-video**

- Can reconstruct backgrounds and object positions.
- Avoid unless explicitly authorised by Christian.

**Seedance 2.0 image-to-video**

- Has produced the most credible car movement in S7.
- Approximately $0.48 for a 4-second clip.
- Does not require a last frame.
- Tends to copy handbag details from the first frame rather than the supplied references.

Use only when the first frame already contains the correct handbag and the result can be visually inspected.

**Seedance 2.5 reference-to-video**

- Long scene prompts can cause it to ignore identity constraints and prohibitions.
- It has also failed to produce the required car movement.
- Avoid for S7.

Do not switch models automatically. New models or unapproved workflows require an explicit pilot and user approval.

## 4. Prompt construction

Every video prompt must be concise, specific and action-oriented.

Maximum target length: **1,500 characters**, where required by the generation workflow.

### Recommended prompt structure

1. **First-frame connection:** establish continuity with the approved starting frame.
2. **Movement:** describe exactly what each subject does.
3. **Camera:** specify camera position and movement.
4. **Scene-specific prohibitions:** describe what must not happen.
5. **Visible elements:** clarify which characters and objects are in the shot.

### Prompt-writing principles

- Do not repeat the entire project Bible.
- Do not repeat generic element descriptions already available through references.
- Include only the permanent constraints relevant to the scene.
- Include all critical movement and continuity instructions.
- Prefer precise positive instructions over long lists of negative instructions.
- Avoid unnecessary narrative explanations.
- Do not include technical workflow instructions that are irrelevant to the video model.

For scenes containing people, conclude the movement description with:

"Modern, energetic commercial pace: crisp, decisive movement"

### Prompt length and validation

After every scene modification:

1. Compile the prompt.
2. Verify its length.
3. Execute `estimate_cost`.
4. Ensure the result contains zero warnings.

Warnings must be resolved before generation because the code may otherwise truncate parts of the prompt.

Never silently remove important constraints to fit the character limit.

If a prompt cannot fit without losing essential information, report the issue and request a decision or restructure the instructions.

### Prompt inspection

The actual compiled prompt sent to the model can only be inspected after generation using:

`check_generations` with `verbose`.

`estimate_cost` does not display the final compiled prompt.

Use this inspection to verify that:

- Instructions were not truncated.
- Correct scene information was included.
- Relevant references were selected.
- No contradictory instructions were introduced.

## 5. Cost management and approval

### Budget

For the Chloe handbag project:

- Total reference budget: **$32 USD**.
- Maximum target cost per scene: **$1.50 USD**.

These values are project-specific and must not automatically become global defaults for other projects.

### Mandatory pre-generation procedure

Before every generation:

1. Execute `estimate_cost`.
2. Calculate the expected generation cost.
3. Set `maxCostUsd`.
4. Verify the operation against the approved budget.
5. Confirm that no warnings remain.
6. Verify that the required approval exists.

### Approval authority

Only Christian can decide:

- Total project budget.
- Maximum cost per scene.
- Budget increases.
- Exceptions to established limits.
- Authorisation to test an unapproved model.

Such decisions must be explicitly expressed through `userApproval`.

Never infer financial approval from previous conversations, general project instructions or an assistant's recommendation.

Never generate a paid clip without the required approval.

## 6. Experimental models and pilot testing

When introducing a model that has not previously been approved for the project:

1. Generate only one test clip.
2. Inspect the result.
3. Compare it with the approved reference and scene requirements.
4. Evaluate visual quality, movement and continuity.
5. Obtain Christian's approval before using the model for additional scenes.

Do not generate multiple clips with an untested model in the hope that one will be acceptable.

## 7. Quality assurance

### Image validation

Inspect every keyframe and edited image.

Verify:

- Character identity.
- Prop identity.
- Correct colours and materials.
- Correct proportions.
- Reference fidelity.
- Absence of unwanted logos, text and details.
- Correct composition.

### Video validation

Inspect generated clips frame by frame when necessary.

Pay particular attention to:

- Distortion during movement.
- Changes in character appearance.
- Handbag deformation.
- Missing or duplicated objects.
- Incorrect vehicle orientation.
- Background reconstruction.
- Camera drift.
- Unnatural acceleration.
- Violations of scene-specific prohibitions.

For product-critical shots, inspect the handbag at sufficient magnification.

### Approval workflow

Every final clip must be approved by both:

- Claude, through visual quality assessment.
- Christian, through direct visual review.

Review clips using the enlarged storyboard/contact sheet.

No clip should enter final editing before both approvals are obtained.

A technically successful generation is not automatically an approved generation.

## 8. Editing and final output

- Format: vertical 9:16.
- Target duration: approximately 30 seconds.
- Source clips: 480p.
- Upscaling: performed during editing.
- Music: 128-135 BPM.
- Cuts: synchronised to musical beats.
- Typical editing rhythm: short, decisive cuts of approximately 2-3 seconds where appropriate.
- Logo and tagline: composited in post-production, never AI-generated.
- All sound effects and music are added during editing.
- No generated dialogue or voice-over.

The final sequence must preserve the narrative and continuity defined in BIBLE.md and SCENES.md.

## 9. Operational checklist

Before each generation:

- [ ] Correct project selected.
- [ ] Correct scene selected.
- [ ] Relevant Bible constraints loaded.
- [ ] Correct scene instructions loaded.
- [ ] Correct elements and reference images selected.
- [ ] Approved model selected.
- [ ] Prompt compiled and inspected.
- [ ] Prompt length validated.
- [ ] `estimate_cost` executed.
- [ ] Zero warnings.
- [ ] `maxCostUsd` configured.
- [ ] Required user approval obtained.

After each generation:

- [ ] Generated clip inspected.
- [ ] First-frame continuity verified.
- [ ] Character and object identity verified.
- [ ] Movement and camera behaviour verified.
- [ ] Scene prohibitions checked.
- [ ] Prompt inspected with `check_generations` and `verbose`.
- [ ] Visual approval obtained from Claude.
- [ ] Visual approval obtained from Christian.

Only approved clips can proceed to final editing.
