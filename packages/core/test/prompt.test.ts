import { describe, expect, it } from "vitest";
import { extractMentions, pickReferences, referenceRolesForScene, renderPrompt } from "../src/prompt.js";
import type { Element } from "../src/domain/types.js";

const el = (handle: string, name: string, imgs = 1): Element => ({
  id: handle, projectId: null, handle, name, kind: "character", description: `${name} rules. Never: legs.`, voiceId: null, rules: [],
  images: Array.from({ length: imgs }, (_, i) => ({ id: `${handle}-${i}`, elementId: handle, url: `https://x/${handle}-${i}.png`, localPath: null, hostedUrl: null, role: i === 0 ? "primary" : "extra", position: i, assetId: null })),
  createdAt: "", updatedAt: "",
});

describe("prompt", () => {
  it("estrae le menzioni, anche con trattini e punteggiatura, ignorando le email", () => {
    expect(extractMentions("@mila abbraccia @nuvi-grande, poi scrive a x@test.com e saluta @Tobi.")).toEqual(["mila", "nuvi-grande", "tobi"]);
  });

  it("sostituisce le menzioni con i nomi e aggiunge le schede", () => {
    const mila = el("mila", "Mila");
    const nuvi = el("nuvi-grande", "Nuvi grande");
    const refs = pickReferences([mila, nuvi], 14);
    const out = renderPrompt({ text: "@mila abbraccia @nuvi-grande", elements: [mila, nuvi], styleNote: "felt look", includeNotes: true, references: refs });
    expect(out).toContain("Mila abbraccia Nuvi grande");
    expect(out).toContain("Style: felt look");
    expect(out).toContain("Reference image 1 shows Mila");
    expect(out).toContain("Never: legs.");
    expect(out).not.toContain("@mila");
  });

  it("senza schede il testo resta pulito (prompt di movimento)", () => {
    const mila = el("mila", "Mila");
    const out = renderPrompt({ text: "@mila corre", elements: [mila], includeNotes: false });
    expect(out).toBe("Mila corre");
  });

  it("rispetta il limite di immagini di riferimento e dà priorità a quella principale di ciascun element", () => {
    const a = el("a", "A", 3);
    const b = el("b", "B", 3);
    const picks = pickReferences([a, b], 3);
    expect(picks.map((p) => p.image.id)).toEqual(["a-0", "b-0", "a-1"]);
  });

  it("sceglie la vista semantica adatta a uno shot vehicle", () => {
    const car = el("car", "Car", 1);
    car.images.push({ id: "car-side", elementId: "car", url: "https://x/car-side.png", localPath: null, hostedUrl: null, role: "side_right", position: 1, assetId: null });
    const roles = referenceRolesForScene({ shotType: "vehicle", title: "Laterale", visualPrompt: "auto vista di fianco", actionStart: "", camera: "" });
    const picks = pickReferences([car], 1, roles);
    expect(picks[0]!.image.role).toBe("side_right");
  });
});
