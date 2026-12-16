export * from "./domain/types.js";
export * from "./errors.js";
export * from "./config.js";
export * from "./models.js";
export * from "./media.js";
export * from "./prompt.js";
export * from "./storyboard.js";
export * from "./direction.js";
export * from "./project-config.js";
export { DOC_FILES, DOC_KINDS, type DocKind } from "./project-docs.js";
export { compilePrompt, type CompileResult } from "./prompt-compiler.js";
export type { DocIssue } from "./doc-lint.js";
export * from "./qa.js";
export { findFfmpeg } from "./frames.js";
export { BIBLE_FILE, BIBLE_SECTIONS } from "./bible.js";
export * from "./studio.js";
export type { ExportOptions, ExportResult } from "./export.js";
export { slugify } from "./util.js";
export { openDb } from "./db/client.js";
export { migrateDataLayout, needsLayoutMigration, type LayoutMigrationResult } from "./layout.js";
export { Repository } from "./db/repository.js";
export type { ElementInput, SceneInput, GenerationFilter, AssetFilter, AssetInsert } from "./db/repository.js";
export * from "./providers/types.js";
export { CheaperInferenceProvider } from "./providers/cheaperinference.js";
export { FalProvider } from "./providers/fal.js";
export { MockProvider } from "./providers/mock.js";

import { loadEnv, resolvePaths } from "./config.js";
import { migrateDataLayout } from "./layout.js";
import { CheaperInferenceProvider } from "./providers/cheaperinference.js";
import { FalProvider } from "./providers/fal.js";
import { Studio } from "./studio.js";

/** Creates the production Studio: loads .env, opens the database and connects the providers. */
export function createStudio(rootDir?: string): Studio {
  loadEnv(rootDir);
  const paths = resolvePaths(rootDir);
  migrateDataLayout(paths);
  return Studio.open(paths, { cheaperinference: new CheaperInferenceProvider(), fal: new FalProvider() });
}
