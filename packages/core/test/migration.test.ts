import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/db/client.js";
import { Repository } from "../src/db/repository.js";

describe("migrazione 2 (asset)", () => {
  it("trasforma le generazioni riuscite in asset e rimappa le approvazioni", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    // stato della versione 1
    db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL)");
    db.exec(MIGRATIONS[0] as string);
    db.prepare("INSERT INTO schema_version (version) VALUES (1)").run();
    const ts = "2026-12-01T10:00:00.000Z";
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1','Vecchio',?)").run(ts);
    db.prepare("INSERT INTO scenes (id, project_id, position, title, duration_s, visual_prompt, approved_keyframe_id) VALUES ('s1','p1',1,'Uno',4,'prompt','g1')").run();
    const gen = db.prepare(
      "INSERT INTO generations (id, project_id, scene_id, kind, stage, provider, model_id, status, output_path, output_url, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    );
    gen.run("g1", "p1", "s1", "image", "keyframe", "fal", "m", "succeeded", "media/p1/g1.png", "https://x/1.png", ts);
    gen.run("g2", "p1", "s1", "image", "keyframe", "fal", "m", "failed", null, null, ts);
    gen.run("g3", "p1", "s1", "speech", "voiceover", "fal", "m", "succeeded", "media/p1/g3.mp3", null, ts);

    migrate(db);

    const repo = new Repository(db);
    const assets = repo.listAssets({ projectId: "p1" });
    expect(assets).toHaveLength(2);
    const kf = assets.find((a) => a.generationId === "g1")!;
    expect(kf).toMatchObject({ kind: "image", source: "generated", localPath: "media/p1/g1.png", url: "https://x/1.png" });
    expect(assets.find((a) => a.generationId === "g3")!.kind).toBe("audio");
    expect(repo.getScene("s1")!.approvedKeyframeId).toBe(kf.id);
    expect(repo.getGeneration("g1")!.assetId).toBe(kf.id);
    expect(repo.getGeneration("g2")!.assetId).toBeNull();
  });
});

describe("migrazione 8 (element per progetto)", () => {
  it("assegna ogni element ai progetti che lo citano, copiandolo se serve; gli altri restano in libreria", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL)");
    for (const m of MIGRATIONS.slice(0, 7)) {
      if (typeof m === "string") db.exec(m);
    }
    db.prepare("INSERT INTO schema_version (version) VALUES (7)").run();
    const ts = "2026-12-01T10:00:00.000Z";
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1','Uno',?), ('p2','Due',?)").run(ts, ts);
    db.prepare("INSERT INTO scenes (id, project_id, position, title, duration_s, visual_prompt) VALUES ('s1','p1',1,'A',4,'@borsa on a seat'), ('s2','p2',1,'B',4,'@borsa and @auto')").run();
    const el = db.prepare("INSERT INTO elements (id, handle, name, kind, description, created_at, updated_at) VALUES (?,?,?,?,?,?,?)");
    el.run("e1", "borsa", "Borsa", "prop", "", ts, ts);
    el.run("e2", "auto", "Auto", "prop", "", ts, ts);
    el.run("e3", "gatto", "Gatto", "character", "", ts, ts);
    db.prepare("INSERT INTO element_images (id, element_id, url, role, position) VALUES ('i1','e1','https://x/b.png','front',0)").run();

    migrate(db);

    const repo = new Repository(db);
    expect(repo.getElementByHandle("borsa", "p1")!.images).toHaveLength(1);
    const copy = repo.getElementByHandle("borsa", "p2")!;
    expect(copy.id).not.toBe("e1");
    expect(copy.images[0]!.url).toBe("https://x/b.png");
    expect(repo.getElementByHandle("auto", "p2")).not.toBeNull();
    expect(repo.getElementByHandle("auto", "p1")).toBeNull();
    expect(repo.getElementByHandle("gatto", null)).not.toBeNull();
    expect(repo.listElements({ projectId: null }).map((e) => e.handle)).toEqual(["gatto"]);
  });
});
