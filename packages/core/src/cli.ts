import { createStudio } from "./index.js";
import { StudioError } from "./errors.js";
import { migrateDataLayout } from "./layout.js";
import { resolvePaths } from "./config.js";
import type { ModelConfig } from "./models.js";

/** Service commands: seed, cache-elements, verify-models, migrate-layout. */

function declaredFields(m: ModelConfig): string[] {
  return [
    m.input.prompt,
    m.input.text,
    m.input.referenceImages?.field,
    m.input.referenceVideos?.field,
    m.input.referenceAudio?.field,
    m.input.startImage,
    m.input.endImage,
    m.input.duration?.field,
    m.input.aspectRatio,
    m.input.resolution,
    m.input.generateAudio,
    m.input.draft,
    m.input.task,
    m.input.voice,
    ...Object.keys(m.input.fixed),
  ].filter((f): f is string => Boolean(f));
}

/** Compares the fields declared in config/models.json with the public OpenAPI schema of each fal endpoint. */
async function verifyFal(models: ModelConfig[]): Promise<number> {
  let bad = 0;
  for (const m of models) {
    const url = `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(m.endpoint)}`;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        console.log(`? ${m.id}: schema not reachable (HTTP ${res.status})`);
        continue;
      }
      const text = await res.text();
      const wanted = declaredFields(m);
      const missing = wanted.filter((f) => !text.includes(`"${f}"`));
      if (missing.length) {
        bad++;
        console.log(`✗ ${m.id}: fields not found in the schema: ${missing.join(", ")}`);
      } else {
        console.log(`✓ ${m.id}: fields present (${wanted.join(", ")})`);
      }
    } catch (e) {
      console.log(`? ${m.id}: verification failed (${(e as Error).message})`);
    }
  }
  return bad;
}

interface CatalogEntry {
  id: string;
  aliases?: string[];
  model_type: string;
  endpoint: string;
  supported_endpoints?: string[];
  supports_image_edit?: boolean;
  media_unit_price?: string | null;
  media_prices?: Record<string, string>;
}

const CI_TYPE_FOR_KIND: Record<string, string[]> = {
  image: ["image"],
  video: ["video"],
  speech: ["speech"],
  sfx: ["speech"],
  music: ["speech"],
};

/** Checks that each CheaperInference model exists in the public catalog, accepts the endpoint, and shows its price. */
async function verifyCheaperInference(models: ModelConfig[]): Promise<number> {
  const base = process.env.CHEAPER_INFERENCE_BASE_URL ?? "https://api.cheaperinference.com";
  let catalog: CatalogEntry[];
  try {
    const res = await fetch(`${base}/public/models`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    catalog = ((await res.json()) as { models: CatalogEntry[] }).models;
  } catch (e) {
    console.log(`? CheaperInference catalog not reachable (${(e as Error).message})`);
    return 0;
  }
  const byId = new Map<string, CatalogEntry>();
  for (const c of catalog) {
    byId.set(c.id, c);
    for (const a of c.aliases ?? []) byId.set(a, c);
  }
  let bad = 0;
  for (const m of models) {
    const wanted = m.input.fixed.model;
    const entry = typeof wanted === "string" ? byId.get(wanted) : undefined;
    if (!entry) {
      bad++;
      console.log(`✗ ${m.id}: model "${String(wanted)}" is not in the CheaperInference catalog`);
      continue;
    }
    const problems: string[] = [];
    if (!CI_TYPE_FOR_KIND[m.kind]?.includes(entry.model_type)) problems.push(`type is ${entry.model_type}, expected ${m.kind}`);
    const endpoints = entry.supported_endpoints ?? [entry.endpoint];
    if (!endpoints.includes(m.endpoint)) problems.push(`endpoint ${m.endpoint} not supported (${endpoints.join(", ")})`);
    if (m.endpoint === "/v1/images/edits" && !entry.supports_image_edit) problems.push("no image editing support");
    if (problems.length) {
      bad++;
      console.log(`✗ ${m.id}: ${problems.join("; ")}`);
    } else {
      const prices = Object.entries(entry.media_prices ?? {}).map(([k, v]) => `${k} $${v}`).join(", ") || (entry.media_unit_price ? `$${entry.media_unit_price}` : "token-based");
      console.log(`✓ ${m.id}: ${entry.id} available (${prices}); declared $${m.pricing.usd}/${m.pricing.unit}`);
    }
  }
  return bad;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];

  if (cmd === "migrate-layout") {
    // Runs before the studio is opened: it moves folders and rewrites stored paths.
    const result = migrateDataLayout(resolvePaths());
    if (!result.moved.length && !result.dbRowsUpdated) console.log("Nothing to migrate: the data folder already uses the English layout.");
    for (const line of result.moved) console.log(`moved ${line}`);
    if (result.dbRowsUpdated) console.log(`Updated ${result.dbRowsUpdated} paths in the database.`);
    if (result.backup) console.log(`Database backup: ${result.backup}`);
    return;
  }

  const studio = createStudio();

  if (cmd === "seed") {
    const { imported } = await studio.importElements();
    console.log(`Imported ${imported} elements from seed/elements.json.`);
    return;
  }

  if (cmd === "cache-elements") {
    const r = await studio.cacheElementImages();
    console.log(`Downloaded ${r.downloaded} images, ${r.skipped} already present, ${r.failed.length} errors.`);
    for (const f of r.failed) console.log(`  @${f.handle}: ${f.error}`);
    if (r.failed.length) process.exitCode = 1;
    return;
  }

  if (cmd === "verify-models") {
    const all = studio.models.list();
    let bad = await verifyCheaperInference(all.filter((x) => x.provider === "cheaperinference"));
    bad += await verifyFal(all.filter((x) => x.provider === "fal"));
    console.log("\nOnly field names and catalog entries are checked. Prices with verified=false must be confirmed by hand on the model pages.");
    if (bad) process.exitCode = 1;
    return;
  }

  console.log("Usage: npm run seed | cache-elements | verify-models | migrate-layout");
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof StudioError ? `${e.code}: ${e.message}` : e);
  process.exitCode = 1;
});
