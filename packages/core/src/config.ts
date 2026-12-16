import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface StudioPaths {
  rootDir: string;
  dataDir: string;
  dbPath: string;
  /** Project folders: <projects>/<project-name>/images|audio|video. The shared elements folder lives here too. */
  projectsDir: string;
  /** Default destination of export_project. */
  exportsDir: string;
  /** Reference images of the elements: <projects>/elements/<handle>/. */
  elementsDir: string;
  modelsConfigPath: string;
  /** House rules that apply to every video (optional: without the file there are no house rules). */
  rulesConfigPath?: string;
  seedElementsPath: string;
}

/** Repository root (packages/core/src → ../../..). */
export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

/** Loads `.env` from the root, if present, without external dependencies (Node ≥ 20.12). */
export function loadEnv(rootDir = repoRoot()): void {
  const file = join(rootDir, ".env");
  if (existsSync(file) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(file);
    } catch (e) {
      console.error(`[fisvideo] .env is not readable: ${(e as Error).message}`);
    }
  }
}

export function resolvePaths(rootDir = repoRoot()): StudioPaths {
  const dataDir = process.env.STUDIO_DATA_DIR ? resolve(process.env.STUDIO_DATA_DIR) : join(rootDir, "data");
  const projectsDir = join(dataDir, "projects");
  return {
    rootDir,
    dataDir,
    dbPath: join(dataDir, "studio.db"),
    projectsDir,
    exportsDir: join(dataDir, "exports"),
    elementsDir: join(dataDir, "library", "elements"),
    modelsConfigPath: join(rootDir, "config", "models.json"),
    rulesConfigPath: join(rootDir, "config", "rules.json"),
    seedElementsPath: join(rootDir, "seed", "elements.json"),
  };
}
