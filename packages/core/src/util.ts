import { readdirSync } from "node:fs";
import { extname, parse } from "node:path";

/** Nome adatto a file e cartelle: minuscolo, senza accenti, parole separate da trattini. */
export function slugify(text: string, max = 50): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

/** Primo nome libero nella cartella (senza estensione): `base`, poi `base-2`, `base-3`... */
export function uniqueBase(dir: string, base: string): string {
  let stems = new Set<string>();
  try {
    stems = new Set(readdirSync(dir).map((f) => parse(f).name));
  } catch {
    /* la cartella non esiste ancora: tutto libero */
  }
  let candidate = base;
  for (let i = 2; stems.has(candidate); i++) candidate = `${base}-${i}`;
  return candidate;
}

export { extname };
