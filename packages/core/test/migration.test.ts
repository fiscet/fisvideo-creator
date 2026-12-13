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
    db.exec(MIGRATIONS[0]!);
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
