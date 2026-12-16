import Database from "better-sqlite3";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { StudioPaths } from "./config.js";

/**
 * One-time move of an existing data folder from the old Italian layout to the English one:
 *
 *   progetti/                  → projects/
 *   elements/<handle>/         → projects/<project>/elements/<handle>/   (library: library/elements/<handle>/)
 *   esportazioni/              → exports/
 *   <project>/immagini         → <project>/images
 *   <project>/montaggio        → <project>/editing
 *   <project>/bibbia.md        → <project>/bible.md   (section titles translated)
 *
 * Paths stored in the database (relative to the data folder) are rewritten to match.
 * Idempotent: running it on an already migrated folder changes nothing.
 */

export interface LayoutMigrationResult {
  moved: string[];
  dbRowsUpdated: number;
  backup?: string;
}

const BIBLE_TITLES: Record<string, string> = {
  "Concept e tono": "Concept and tone",
  "Personaggi ed elements": "Characters and elements",
  "Stile visivo": "Visual style",
  Brand: "Brand",
  "Audio e musica": "Audio and music",
  "Modelli e impostazioni": "Models and settings",
  "Regole e divieti": "Rules and prohibitions",
  Decisioni: "Decisions",
};

const OLD_LAYOUT_MARKERS = (dataDir: string) => [join(dataDir, "progetti"), join(dataDir, "esportazioni"), join(dataDir, "elements")];

export function needsLayoutMigration(paths: StudioPaths): boolean {
  return (
    OLD_LAYOUT_MARKERS(paths.dataDir).some((p) => existsSync(p)) ||
    existsSync(join(paths.projectsDir, "elements")) ||
    hasLegacyPathsInDb(paths)
  );
}

function hasLegacyPathsInDb(paths: StudioPaths): boolean {
  if (!existsSync(paths.dbPath)) return false;
  const db = new Database(paths.dbPath, { readonly: true });
  try {
    return LEGACY_DB_COLUMNS.some(({ table, column }) => {
      if (!tableExists(db, table)) return false;
      const row = db.prepare(`SELECT 1 FROM ${table} WHERE ${legacyWhere(column)} LIMIT 1`).get();
      return Boolean(row);
    });
  } finally {
    db.close();
  }
}

const LEGACY_DB_COLUMNS = [
  { table: "assets", column: "local_path" },
  { table: "element_images", column: "local_path" },
  { table: "generations", column: "output_path" },
];

const legacyWhere = (column: string) =>
  `(${column} LIKE 'progetti/%' OR ${column} LIKE 'elements/%' OR ${column} LIKE 'esportazioni/%')`;

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** Renames `from` to `to` when only `from` exists. Returns true when something moved. */
function move(from: string, to: string, moved: string[]): boolean {
  if (!existsSync(from) || existsSync(to)) return false;
  mkdirSync(join(to, ".."), { recursive: true });
  renameSync(from, to);
  moved.push(`${from} → ${to}`);
  return true;
}

function translateBible(file: string): void {
  let text = readFileSync(file, "utf8");
  const original = text;
  text = text.replace(/^# Bibbia: /m, "# Bible: ");
  for (const [it, en] of Object.entries(BIBLE_TITLES)) text = text.replaceAll(new RegExp(`^## ${it}$`, "gm"), `## ${en}`);
  text = text.replaceAll("(da compilare)", "(to be filled in)");
  text = text.replace("<!-- auto:start (generato dal database, non modificare a mano) -->", "<!-- auto:start (generated from the database, do not edit by hand) -->");
  if (text !== original) writeFileSync(file, text);
}

export function migrateDataLayout(paths: StudioPaths): LayoutMigrationResult {
  const { dataDir } = paths;
  const moved: string[] = [];
  const result: LayoutMigrationResult = { moved, dbRowsUpdated: 0 };
  if (!needsLayoutMigration(paths)) return result;

  // 1. Safety copy of the database (files are only renamed, never rewritten).
  if (existsSync(paths.dbPath)) {
    const stamp = new Date().toISOString().slice(0, 10);
    const dir = join(dataDir, "backup", `${stamp}-before-english-layout`);
    if (!existsSync(join(dir, "studio.db"))) {
      mkdirSync(dir, { recursive: true });
      const db = new Database(paths.dbPath);
      try {
        db.exec(`VACUUM INTO '${join(dir, "studio.db").replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
      result.backup = dir;
    }
  }

  // 2. Folders.
  const oldProjects = join(dataDir, "progetti");
  move(oldProjects, paths.projectsDir, moved);
  const sharedElements = join(dataDir, "elements");
  if (existsSync(sharedElements)) {
    mkdirSync(paths.projectsDir, { recursive: true });
    move(sharedElements, join(paths.projectsDir, "elements"), moved); // placed per project below
  }
  move(join(dataDir, "esportazioni"), paths.exportsDir, moved);
  if (existsSync(paths.projectsDir)) {
    for (const entry of readdirSafe(paths.projectsDir)) {
      if (entry === "elements") continue;
      const dir = join(paths.projectsDir, entry);
      move(join(dir, "immagini"), join(dir, "images"), moved);
      move(join(dir, "montaggio"), join(dir, "editing"), moved);
      move(join(dir, "bibbia.md"), join(dir, "bible.md"), moved);
      if (existsSync(join(dir, "bible.md"))) translateBible(join(dir, "bible.md"));
    }
  }

  // 3. Paths stored in the database.
  if (existsSync(paths.dbPath)) {
    const db = new Database(paths.dbPath);
    try {
      db.transaction(() => {
        for (const { table, column } of LEGACY_DB_COLUMNS) {
          if (!tableExists(db, table)) continue;
          const rows = db.prepare(`SELECT rowid AS id, ${column} AS path FROM ${table} WHERE ${legacyWhere(column)}`).all() as { id: number; path: string }[];
          const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
          for (const r of rows) {
            update.run(rewriteLegacyPath(r.path), r.id);
            result.dbRowsUpdated++;
          }
        }
      })();
    } finally {
      db.close();
    }
  }
  if (existsSync(paths.dbPath)) result.dbRowsUpdated += placeElementImages(paths, moved);
  return result;
}

/** Moves element images from the shared folder to <project>/elements/<handle>/ and updates their paths. */
function placeElementImages(paths: StudioPaths, moved: string[]): number {
  const shared = join(paths.projectsDir, "elements");
  if (!existsSync(shared)) return 0;
  const db = new Database(paths.dbPath);
  let updated = 0;
  const sources = new Set<string>();
  try {
    if (!tableExists(db, "element_images")) return 0;
    const rows = db
      .prepare(
        `SELECT i.rowid AS id, i.local_path AS path, e.handle AS handle, p.folder AS folder
           FROM element_images i JOIN elements e ON e.id = i.element_id LEFT JOIN projects p ON p.id = e.project_id
          WHERE i.local_path LIKE 'projects/elements/%'`,
      )
      .all() as { id: number; path: string; handle: string; folder: string | null }[];
    const update = db.prepare("UPDATE element_images SET local_path = ? WHERE rowid = ?");
    db.transaction(() => {
      for (const r of rows) {
        const from = join(paths.dataDir, r.path);
        if (!existsSync(from)) continue;
        const destDir = r.folder ? join(paths.projectsDir, r.folder, "elements", r.handle) : join(paths.elementsDir, r.handle);
        mkdirSync(destDir, { recursive: true });
        const dest = join(destDir, basename(r.path));
        if (!existsSync(dest)) copyFileSync(from, dest);
        sources.add(from);
        update.run(join(dest.slice(paths.dataDir.length + 1)), r.id);
        updated++;
      }
    })();
  } finally {
    db.close();
  }
  for (const f of sources) rmSync(f, { force: true });
  pruneEmpty(shared);
  if (sources.size) moved.push(`${sources.size} element images → per-project elements/ folders`);
  return updated;
}

function pruneEmpty(dir: string): void {
  for (const e of readdirSafe(dir)) {
    const p = join(dir, e);
    try {
      pruneEmpty(p);
    } catch {
      /* a file */
    }
  }
  try {
    rmdirSync(dir);
  } catch {
    /* not empty */
  }
}

/** progetti/<p>/immagini/x.png → projects/<p>/images/x.png; elements/<h>/x → projects/elements/<h>/x. */
export function rewriteLegacyPath(path: string): string {
  if (path.startsWith("elements/")) return `projects/${path}`; // placed per project afterwards
  if (path.startsWith("esportazioni/")) return `exports/${path.slice("esportazioni/".length)}`;
  if (!path.startsWith("progetti/")) return path;
  const parts = path.split("/");
  parts[0] = "projects";
  if (parts[2] === "immagini") parts[2] = "images";
  else if (parts[2] === "montaggio") parts[2] = "editing";
  return parts.join("/");
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
