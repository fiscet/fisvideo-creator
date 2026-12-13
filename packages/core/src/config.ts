import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface StudioPaths {
  rootDir: string;
  dataDir: string;
  dbPath: string;
  /** Cartelle dei progetti: <progetti>/<nome-progetto>/immagini|audio|video. */
  projectsDir: string;
  /** Destinazione predefinita di export_project. */
  exportsDir: string;
  elementsDir: string;
  modelsConfigPath: string;
  /** Regole di casa valide per ogni video (facoltativo: senza file nessuna regola di casa). */
  rulesConfigPath?: string;
  seedElementsPath: string;
}

/** Radice del repository (packages/core/src → ../../..). */
export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

/** Carica `.env` dalla radice, se esiste, senza dipendenze esterne (Node ≥ 20.12). */
export function loadEnv(rootDir = repoRoot()): void {
  const file = join(rootDir, ".env");
  if (existsSync(file) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(file);
    } catch (e) {
      console.error(`[fisvideo] .env non leggibile: ${(e as Error).message}`);
    }
  }
}

export function resolvePaths(rootDir = repoRoot()): StudioPaths {
  const dataDir = process.env.STUDIO_DATA_DIR ? resolve(process.env.STUDIO_DATA_DIR) : join(rootDir, "data");
  return {
    rootDir,
    dataDir,
    dbPath: join(dataDir, "studio.db"),
    projectsDir: join(dataDir, "progetti"),
    exportsDir: join(dataDir, "esportazioni"),
    elementsDir: join(dataDir, "elements"),
    modelsConfigPath: join(rootDir, "config", "models.json"),
    rulesConfigPath: join(rootDir, "config", "rules.json"),
    seedElementsPath: join(rootDir, "seed", "elements.json"),
  };
}
