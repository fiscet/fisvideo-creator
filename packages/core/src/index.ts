export * from "./domain/types.js";
export * from "./errors.js";
export * from "./config.js";
export * from "./models.js";
export * from "./media.js";
export * from "./prompt.js";
export * from "./storyboard.js";
export * from "./direction.js";
export * from "./qa.js";
export { findFfmpeg } from "./frames.js";
export { BIBLE_FILE, BIBLE_SECTIONS } from "./bible.js";
export * from "./studio.js";
export type { ExportOptions, ExportResult } from "./export.js";
export { slugify } from "./util.js";
export { openDb } from "./db/client.js";
export { Repository } from "./db/repository.js";
export type { ElementInput, SceneInput, GenerationFilter, AssetFilter, AssetInsert } from "./db/repository.js";
export * from "./providers/types.js";
export { FalProvider } from "./providers/fal.js";
export { MockProvider } from "./providers/mock.js";

import { loadEnv, resolvePaths } from "./config.js";
import { FalProvider } from "./providers/fal.js";
import { Studio } from "./studio.js";

/** Crea lo Studio di produzione: carica .env, apre il database e collega fal. */
export function createStudio(rootDir?: string): Studio {
  loadEnv(rootDir);
  const paths = resolvePaths(rootDir);
  return Studio.open(paths, { fal: new FalProvider() });
}
