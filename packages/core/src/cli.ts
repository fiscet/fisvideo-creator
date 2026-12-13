import { createStudio } from "./index.js";
import { StudioError } from "./errors.js";

/** Comandi di servizio: seed, cache-elements, verify-models. */
async function main(): Promise<void> {
  const cmd = process.argv[2];
  const studio = createStudio();

  if (cmd === "seed") {
    const { imported } = await studio.importElements();
    console.log(`Importati ${imported} elements da seed/elements.json.`);
    return;
  }

  if (cmd === "cache-elements") {
    const r = await studio.cacheElementImages();
    console.log(`Scaricate ${r.downloaded} immagini, già presenti ${r.skipped}, errori ${r.failed.length}.`);
    for (const f of r.failed) console.log(`  @${f.handle}: ${f.error}`);
    if (r.failed.length) process.exitCode = 1;
    return;
  }

  if (cmd === "verify-models") {
    // Confronta i campi dichiarati in config/models.json con lo schema OpenAPI pubblico di ciascun endpoint fal.
    let bad = 0;
    for (const m of studio.models.list().filter((x) => x.provider === "fal")) {
      const url = `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(m.endpoint)}`;
      try {
        const res = await fetch(url);
        if (!res.ok) {
          console.log(`? ${m.id}: schema non raggiungibile (HTTP ${res.status})`);
          continue;
        }
        const text = await res.text();
        const wanted = [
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
        const missing = wanted.filter((f) => !text.includes(`"${f}"`));
        if (missing.length) {
          bad++;
          console.log(`✗ ${m.id}: campi non trovati nello schema: ${missing.join(", ")}`);
        } else {
          console.log(`✓ ${m.id}: campi presenti (${wanted.join(", ")})`);
        }
      } catch (e) {
        console.log(`? ${m.id}: verifica non riuscita (${(e as Error).message})`);
      }
    }
    console.log("\nIl controllo riguarda solo i nomi dei campi. I prezzi con verified=false vanno controllati a mano sulle pagine dei modelli.");
    if (bad) process.exitCode = 1;
    return;
  }

  console.log("Uso: npm run seed | cache-elements | verify-models");
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof StudioError ? `${e.code}: ${e.message}` : e);
  process.exitCode = 1;
});
