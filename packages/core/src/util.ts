import { readdirSync } from "node:fs";
import { extname, parse } from "node:path";

/** Name suitable for files and folders: lowercase, no accents, words separated by hyphens. */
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

/** First free name in the folder (without extension): `base`, then `base-2`, `base-3`... */
export function uniqueBase(dir: string, base: string): string {
  let stems = new Set<string>();
  try {
    stems = new Set(readdirSync(dir).map((f) => parse(f).name));
  } catch {
    /* the folder does not exist yet: everything is free */
  }
  let candidate = base;
  for (let i = 2; stems.has(candidate); i++) candidate = `${base}-${i}`;
  return candidate;
}

export { extname };
