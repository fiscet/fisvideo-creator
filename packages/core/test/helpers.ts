import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/client.js";
import { Repository } from "../src/db/repository.js";
import { ModelRegistry } from "../src/models.js";
import { MockProvider } from "../src/providers/mock.js";
import { Studio } from "../src/studio.js";
import { repoRoot, resolvePaths } from "../src/config.js";

export function makeStudio(opts: { pollsBeforeDone?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "fisvideo-test-"));
  const rootDir = repoRoot();
  const paths = { ...resolvePaths(rootDir), dataDir, dbPath: join(dataDir, "studio.db"), projectsDir: join(dataDir, "projects"), exportsDir: join(dataDir, "exports"), elementsDir: join(dataDir, "library", "elements") };
  const provider = new MockProvider(opts.pollsBeforeDone ?? 1);
  const studio = new Studio({
    repo: new Repository(openDb(paths.dbPath)),
    models: ModelRegistry.fromFile(paths.modelsConfigPath),
    providers: { cheaperinference: provider, fal: provider },
    paths,
    fetchFile: async (url) => ({
      data: new TextEncoder().encode("fake"),
      contentType: url.endsWith(".mp3") ? "audio/mpeg" : url.endsWith(".mp4") ? "video/mp4" : "image/png",
    }),
  });
  return { studio, provider, paths };
}
