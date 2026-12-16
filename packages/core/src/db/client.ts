import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export type Db = Database.Database;

export type Migration = string | ((db: Db) => void);

export const MIGRATIONS: Migration[] = [
  /* 1 */ `
  CREATE TABLE elements (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    voice_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE element_images (
    id TEXT PRIMARY KEY,
    element_id TEXT NOT NULL REFERENCES elements(id) ON DELETE CASCADE,
    url TEXT,
    local_path TEXT,
    hosted_url TEXT,
    role TEXT NOT NULL DEFAULT 'primary',
    position INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_element_images_element ON element_images(element_id);

  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    brief TEXT NOT NULL DEFAULT '',
    aspect_ratio TEXT NOT NULL DEFAULT '16:9',
    style_note TEXT NOT NULL DEFAULT '',
    budget_usd REAL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE scenes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    duration_s REAL NOT NULL,
    visual_prompt TEXT NOT NULL,
    motion_prompt TEXT NOT NULL DEFAULT '',
    camera TEXT NOT NULL DEFAULT '',
    voiceover TEXT NOT NULL DEFAULT '',
    sfx TEXT NOT NULL DEFAULT '',
    approved_keyframe_id TEXT,
    approved_clip_id TEXT
  );
  CREATE INDEX idx_scenes_project ON scenes(project_id, position);

  CREATE TABLE generations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    stage TEXT NOT NULL,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    request_id TEXT,
    output_url TEXT,
    output_path TEXT,
    hosted_url TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_generations_project ON generations(project_id);
  CREATE INDEX idx_generations_scene ON generations(scene_id);
  `,
  /* 2: project assets */ `
  CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL,
    generation_id TEXT UNIQUE REFERENCES generations(id) ON DELETE SET NULL,
    parent_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    mime TEXT,
    local_path TEXT,
    url TEXT,
    hosted_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_assets_project ON assets(project_id, kind);

  ALTER TABLE element_images ADD COLUMN asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL;
  ALTER TABLE scenes ADD COLUMN approved_voiceover_id TEXT;
  ALTER TABLE scenes ADD COLUMN approved_sfx_id TEXT;

  -- Successful generations become assets; approvals move from generation ids to asset ids.
  INSERT INTO assets (id, project_id, kind, name, description, tags_json, source, generation_id, local_path, url, hosted_url, created_at, updated_at)
  SELECT lower(hex(randomblob(16))), g.project_id,
         CASE g.kind WHEN 'image' THEN 'image' WHEN 'video' THEN 'video' ELSE 'audio' END,
         g.stage || ' ' || substr(g.id, 1, 8), '', '[]', 'generated', g.id,
         g.output_path, g.output_url, g.hosted_url, g.created_at, g.created_at
  FROM generations g WHERE g.status = 'succeeded';

  UPDATE scenes SET approved_keyframe_id = (SELECT a.id FROM assets a WHERE a.generation_id = scenes.approved_keyframe_id)
    WHERE approved_keyframe_id IS NOT NULL;
  UPDATE scenes SET approved_clip_id = (SELECT a.id FROM assets a WHERE a.generation_id = scenes.approved_clip_id)
    WHERE approved_clip_id IS NOT NULL;
  `,
  /* 3: readable project folder (assigned on first use if missing) */ `
  ALTER TABLE projects ADD COLUMN folder TEXT;
  `,
  /* 4: direction (geography, shot specification, continuity) and quality checks */ `
  ALTER TABLE projects ADD COLUMN geography TEXT NOT NULL DEFAULT '';
  ALTER TABLE scenes ADD COLUMN shot_type TEXT NOT NULL DEFAULT 'other';
  ALTER TABLE scenes ADD COLUMN action_start TEXT NOT NULL DEFAULT '';
  ALTER TABLE scenes ADD COLUMN action_end TEXT NOT NULL DEFAULT '';
  ALTER TABLE scenes ADD COLUMN continuity_json TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE scenes ADD COLUMN must_not_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE scenes ADD COLUMN transition TEXT NOT NULL DEFAULT 'cut';
  ALTER TABLE scenes ADD COLUMN screen_direction TEXT;

  CREATE TABLE reviews (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    related_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    batch_id TEXT NOT NULL,
    target TEXT NOT NULL,
    judge_id TEXT NOT NULL,
    endpoint TEXT,
    request_id TEXT,
    prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    verdict TEXT,
    issues_json TEXT NOT NULL DEFAULT '[]',
    raw TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_reviews_asset ON reviews(asset_id, created_at);
  CREATE INDEX idx_reviews_batch ON reviews(batch_id);
  `,
  /* 5: blocking in coordinate di schermo e compito d'attore */ `
  ALTER TABLE scenes ADD COLUMN blocking_json TEXT;
  ALTER TABLE scenes ADD COLUMN acting TEXT NOT NULL DEFAULT '';
  `,
  /* 6: fixed project rules, checked in every review */ `
  ALTER TABLE projects ADD COLUMN invariants_json TEXT NOT NULL DEFAULT '[]';
  `,
  /* 7: fixed element rules, valid in every project */ `
  ALTER TABLE elements ADD COLUMN rules_json TEXT NOT NULL DEFAULT '[]';
  `,
  /* 8: elements belong to a project (project_id NULL = library to copy them from) */ migrateElementsToProjects,
  /* 9: per-scene geography, per-scene spending cap, user authorizations */ `
  ALTER TABLE scenes ADD COLUMN use_geography INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE projects ADD COLUMN scene_budget_usd REAL;
  `,
  /* 10: reviews stay (with their cost) even when the reviewed asset is deleted */ rebuildReviewsKeepCost,
  /* 11: structured project config (default models, prompt limit, docs version) and location tags per scene */ `
  ALTER TABLE projects ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE scenes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
  `,
];

/** Before migration 10, deleting an asset deleted its reviews, and the recorded spending with them. */
function rebuildReviewsKeepCost(db: Db): void {
  db.exec(`
  CREATE TABLE reviews_new (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    related_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    batch_id TEXT NOT NULL,
    target TEXT NOT NULL,
    judge_id TEXT NOT NULL,
    endpoint TEXT,
    request_id TEXT,
    prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    verdict TEXT,
    issues_json TEXT NOT NULL DEFAULT '[]',
    raw TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  INSERT INTO reviews_new SELECT id, project_id, scene_id, asset_id, related_asset_id, batch_id, target, judge_id, endpoint, request_id, prompt,
    status, verdict, issues_json, raw, cost_usd, error, created_at, finished_at FROM reviews;
  DROP TABLE reviews;
  ALTER TABLE reviews_new RENAME TO reviews;
  CREATE INDEX idx_reviews_asset ON reviews(asset_id, created_at);
  CREATE INDEX idx_reviews_batch ON reviews(batch_id);
  `);
}

const MENTION_RE = /(?<![\w@.])@([a-z0-9]+(?:-[a-z0-9]+)*)/gi;

/**
  * Rebuilds the elements table with project_id and a handle that is unique per project.
  * Each element goes to the project whose scenes mention it; if several projects mention it, each
  * gets a copy (same images). Elements never mentioned stay in the library (project_id NULL).
 */
function migrateElementsToProjects(db: Db): void {
  db.exec(`
  CREATE TABLE elements_new (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    handle TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    voice_id TEXT,
    rules_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO elements_new (id, project_id, handle, name, kind, description, voice_id, rules_json, created_at, updated_at)
    SELECT id, NULL, handle, name, kind, description, voice_id, rules_json, created_at, updated_at FROM elements;
  DROP TABLE elements;
  ALTER TABLE elements_new RENAME TO elements;
  CREATE UNIQUE INDEX idx_elements_project_handle ON elements(COALESCE(project_id, ''), handle);
  CREATE INDEX idx_elements_project ON elements(project_id);
  `);
  const scenes = db
    .prepare("SELECT project_id, visual_prompt, motion_prompt, camera, action_start, action_end, continuity_json, must_not_json FROM scenes")
    .all() as Record<string, string>[];
  const mentionsByProject = new Map<string, Set<string>>();
  for (const s of scenes) {
    const text = [s.visual_prompt, s.motion_prompt, s.camera, s.action_start, s.action_end, s.continuity_json, s.must_not_json].join("\n");
    const set = mentionsByProject.get(s.project_id!) ?? new Set<string>();
    for (const m of text.matchAll(MENTION_RE)) set.add(m[1]!.toLowerCase());
    mentionsByProject.set(s.project_id!, set);
  }
  const elements = db.prepare("SELECT * FROM elements").all() as Record<string, string | null>[];
  const images = db.prepare("SELECT * FROM element_images WHERE element_id = ?");
  const insertElement = db.prepare(
    "INSERT INTO elements (id, project_id, handle, name, kind, description, voice_id, rules_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  const insertImage = db.prepare(
    "INSERT INTO element_images (id, element_id, url, local_path, hosted_url, role, position, asset_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  for (const el of elements) {
    const projects = [...mentionsByProject.entries()].filter(([, set]) => set.has(el.handle!)).map(([pid]) => pid);
    if (!projects.length) continue;
    db.prepare("UPDATE elements SET project_id = ? WHERE id = ?").run(projects[0], el.id);
    for (const pid of projects.slice(1)) {
      const copyId = randomUUID();
      insertElement.run(copyId, pid, el.handle, el.name, el.kind, el.description, el.voice_id, el.rules_json, el.created_at, el.updated_at);
      for (const img of images.all(el.id) as Record<string, string | number | null>[]) {
        insertImage.run(randomUUID(), copyId, img.url, img.local_path, img.hosted_url, img.role, img.position, img.asset_id);
      }
    }
  }
}

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
  let current = row.v ?? 0;
  while (current < MIGRATIONS.length) {
    const step = MIGRATIONS[current]!;
    const next = current + 1;
    // Code migrations rebuild tables: foreign keys must be suspended (outside the transaction).
    const rebuild = typeof step === "function";
    if (rebuild) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        if (typeof step === "function") step(db);
        else db.exec(step);
        db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(next);
      })();
    } finally {
      if (rebuild) db.pragma("foreign_keys = ON");
    }
    if (rebuild) {
      const broken = db.pragma("foreign_key_check") as unknown[];
      if (broken.length) throw new Error(`Migration ${next}: ${broken.length} invalid references after the rebuild.`);
    }
    current = next;
  }
}
