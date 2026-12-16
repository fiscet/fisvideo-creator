import { describe, expect, it } from "vitest";
import { compilePrompt } from "../src/prompt-compiler.js";
import { findConflicts, isDuplicate, looksItalian } from "../src/text-analysis.js";
import { listItems, normalizeTitle, parseSections, quotedStrings } from "../src/markdown-doc.js";
import { selectUnits, sourceApplies, writeSection, type DocUnit, type ProjectDocs } from "../src/project-docs.js";
import { parseProjectConfig, type PromptSource } from "../src/project-config.js";
import type { PromptSection } from "../src/direction.js";

const sec = (label: string, text: string, priority = 1): PromptSection => ({ label, text, priority });
const unit = (over: Partial<DocUnit> & { text: string }): DocUnit => ({
  id: "src#1", sourceId: "src", doc: "bible", heading: "Rules", level: 1, fundamental: true, placement: "end", ...over,
});
const id = (t: string) => t;

describe("prompt compiler", () => {
  it("is deterministic: same input, same prompt and same trace", () => {
    const input = { sections: [sec("base", "A car on a road", 0), sec("never", "Never: smoke")], docUnits: [unit({ text: "The car only moves forward" })], render: id };
    expect(compilePrompt(input)).toEqual(compilePrompt(input));
  });

  it("puts document sections after the base and before the closing restrictions, user instructions last", () => {
    const r = compilePrompt({
      sections: [sec("base", "Woman walks", 0), sec("camera", "Camera: static"), sec("restrictions", "Clean image.", 2)],
      docUnits: [unit({ text: "Crisp, decisive movement", sourceId: "pace", id: "pace#1", level: 3, fundamental: false, placement: "afterBase" }), unit({ text: "No guardrail on the ocean side", sourceId: "road", id: "road#1" })],
      userInstructions: "Slightly warmer light",
      render: id,
    });
    expect(r.included.map((i) => i.label)).toEqual(["base", "pace", "camera", "road", "restrictions", "user"]);
    expect(r.prompt.split("\n").at(-1)).toBe("Slightly warmer light");
  });

  it("removes a repeated instruction and says where it already was", () => {
    const r = compilePrompt({
      sections: [sec("base", "She walks to the door. Modern, energetic commercial pace: crisp, decisive movement", 0)],
      docUnits: [unit({ text: "Modern, energetic commercial pace: crisp, decisive movement", sourceId: "pace", id: "pace#1" })],
      render: id,
    });
    expect(r.prompt.match(/crisp, decisive movement/g)).toHaveLength(1);
    expect(r.duplicates).toEqual([{ dropped: "pace#1", keptIn: "base" }]);
  });

  it("never truncates: over the limit it drops only non-fundamental sections and reports what is left", () => {
    const r = compilePrompt({
      sections: [sec("base", "x".repeat(300), 0), sec("never", "Never: " + "y".repeat(300)), sec("acting", "Performance: " + "z".repeat(200), 3)],
      docUnits: [unit({ text: "Pace words here for the style", sourceId: "pace", id: "pace#1", level: 3, fundamental: false })],
      softLimit: 400,
      render: id,
    });
    expect(r.dropped.map((d) => d.label).sort()).toEqual(["acting", "pace"]);
    expect(r.prompt).toContain("y".repeat(300)); // fundamental text intact, not cut
    expect(r.prompt.length).toBeGreaterThan(400);
    expect(r.warnings.join(" ")).toMatch(/over the 400 limit/);
    expect(r.errors).toEqual([]);
  });

  it("drops the weakest level first", () => {
    const r = compilePrompt({
      sections: [sec("base", "a".repeat(100), 0), sec("acting", "Performance: " + "b".repeat(100), 3)],
      docUnits: [unit({ text: "Style note words " + "c".repeat(60), sourceId: "style", id: "style#1", level: 4, fundamental: false })],
      userInstructions: "d".repeat(80),
      softLimit: 280,
      render: id,
    });
    expect(r.dropped.map((d) => d.label)).toEqual(["user", "style"]); // 5 before 4, then fits
  });

  it("puts back a small section that still fits once a bigger one is gone", () => {
    const r = compilePrompt({
      sections: [sec("base", "a".repeat(100), 0), sec("acting", "Performance: " + "b".repeat(150), 3)],
      docUnits: [unit({ text: "Short pace sentence here", sourceId: "pace", id: "pace#1", level: 3, fundamental: false })],
      softLimit: 160,
      render: id,
    });
    expect(r.dropped.map((d) => d.label)).toEqual(["acting"]);
    expect(r.prompt).toContain("Short pace sentence here");
  });

  it("over the hard limit of the model is an error, not a cut", () => {
    const r = compilePrompt({ sections: [sec("base", "x".repeat(500), 0)], docUnits: [], hardLimit: 300, render: id });
    expect(r.errors[0]).toMatch(/over the model limit of 300/);
    expect(r.prompt).toHaveLength(500);
  });

  it("reports a user instruction that contradicts a project rule and keeps both", () => {
    const r = compilePrompt({
      sections: [sec("base", "Road shot", 0)],
      docUnits: [unit({ text: "No guardrails, fences or barriers along the ocean-side road edge." })],
      userInstructions: "Add a metal guardrail along the ocean-side road edge",
      render: id,
    });
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]!.higher).toBe("src");
    expect(r.warnings.join(" ")).toMatch(/Conflict/);
    expect(r.prompt).toContain("guardrail along");
    expect(r.prompt).toContain("No guardrails");
  });
});

describe("text analysis", () => {
  it("does not report a conflict between unrelated sentences sharing one word", () => {
    expect(findConflicts({ id: "bible", text: "No logos, badges or brand marks on the car, clothing or handbag." }, { id: "s10", text: "Clear space in the upper sky for the brand logo." })).toEqual([]);
  });
  it("negated mentions are not conflicts", () => {
    expect(findConflicts({ id: "b", text: "No guardrails or barriers along the ocean-side road edge." }, { id: "s", text: "Along the ocean-side road edge there is no guardrail or barrier." })).toEqual([]);
  });
  it("detects always versus never", () => {
    expect(findConflicts({ id: "b", text: "The kitten always stays in her right arm." }, { id: "s", text: "The kitten never stays in her right arm." })).toHaveLength(1);
  });
  it("finds paraphrased duplicates and Italian text", () => {
    expect(isDuplicate("The car only moves forwards, nose first.", "The car only ever moves forward, nose first")).toBe(true);
    expect(isDuplicate("The car moves forward", "The woman holds the bag")).toBe(false);
    expect(looksItalian("La borsa deve sempre restare sul sedile del passeggero e non cade mai")).toBe(true);
    expect(looksItalian("The handbag must always stay on the passenger seat")).toBe(false);
  });
});

const DOC = `# Bible

## 1. Overview
Intro

## 4. Coastal road: geography

### Permanent road and vehicle rules

1. The car stays in the right-hand lane.
2. No guardrails or barriers.

## 5. Constraints

- No text or logos.
- From S5 onwards, the kitten stays in her right arm.

### Prompt-writing principles

For people, end the movement with:

"Modern, energetic commercial pace: crisp, decisive movement"
`;

describe("documents: sections, selection, editing", () => {
  it("splits by heading and ignores numbering when matching titles", () => {
    const s = parseSections(DOC);
    expect(normalizeTitle("4. Coastal road: geography")).toBe("coastal road geography");
    expect(s.find((x) => x.key === "permanent road and vehicle rules")!.path).toEqual(["Bible", "4. Coastal road: geography"]);
    expect(listItems(s.find((x) => x.key === "constraints")!.body)).toEqual(["No text or logos.", "From S5 onwards, the kitten stays in her right arm."]);
    expect(quotedStrings(s.at(-1)!.body)).toEqual(["Modern, energetic commercial pace: crisp, decisive movement"]);
  });

  const docs = { bible: { kind: "bible", origin: "project", path: "b", markdown: DOC, sections: parseSections(DOC) }, scenes: { kind: "scenes", origin: "missing", path: null, markdown: "", sections: [] }, generation_rules: { kind: "generation_rules", origin: "missing", path: null, markdown: "", sections: [] } } as ProjectDocs;
  const road: PromptSource = { id: "road", doc: "bible", heading: "Permanent road and vehicle rules", take: "items", stages: ["keyframe"], level: 1, scope: ["road"], placement: "end" };
  const ctx = (tags: string[], useGeography = true, stage: "keyframe" | "clip" = "keyframe") => ({ stage, scene: { tags, useGeography, shotType: "vehicle" as const }, elements: [{ handle: "donna", kind: "character" as const }], modelId: "m" });

  it("selects by scope: tagged scene, other location, and untagged scene following useGeography", () => {
    expect(selectUnits([road], docs, ctx(["road"])).units.map((u) => u.text)).toEqual(["The car stays in the right-hand lane.", "No guardrails or barriers."]);
    expect(selectUnits([road], docs, ctx(["villa"])).units).toEqual([]);
    expect(selectUnits([road], docs, ctx([], true)).units).toHaveLength(2);
    expect(selectUnits([road], docs, ctx([], false)).units).toEqual([]);
  });

  it("selects by stage, element and model, and says why a source was left out", () => {
    const pace: PromptSource = { id: "pace", doc: "bible", heading: "Prompt-writing principles", take: "quotes", stages: ["clip"], level: 3, elementKinds: ["character"], placement: "afterBase" };
    expect(selectUnits([pace], docs, ctx([], true, "keyframe")).report[0]!.skipped).toMatch(/stage keyframe/);
    expect(selectUnits([pace], docs, ctx([], true, "clip")).units[0]!.text).toBe("Modern, energetic commercial pace: crisp, decisive movement");
    expect(sourceApplies({ ...pace, elements: ["borsa"] }, ctx([], true, "clip"))).toMatch(/@borsa/);
    expect(sourceApplies({ ...pace, models: ["seedance"] }, ctx([], true, "clip"))).toMatch(/model m/);
  });

  it("warns about a section that does not exist instead of ignoring it", () => {
    const r = selectUnits([{ ...road, heading: "Nope" }], docs, ctx(["road"]));
    expect(r.units).toEqual([]);
    expect(r.warnings[0]).toMatch(/section "Nope" not found/);
  });

  it("edits one section without touching the rest", () => {
    const next = writeSection(DOC, "5. Constraints", "- Only this.", "replace");
    expect(next).toContain("- Only this.");
    expect(next).not.toContain("No text or logos.");
    expect(next).toContain("Permanent road and vehicle rules");
    expect(writeSection(DOC, "Brand", "x", "replace")).toMatch(/## Brand\n\nx\n$/);
    expect(writeSection(DOC, "Overview", "More.", "append")).toContain("Intro\nMore.");
  });

  it("validates the config and rejects duplicate source ids", () => {
    expect(() => parseProjectConfig({ promptSources: [{ id: "a", doc: "bible", heading: "x" }, { id: "a", doc: "bible", heading: "y" }] })).toThrow(/duplicate/);
    expect(parseProjectConfig({ promptSources: [{ id: "a", doc: "bible", heading: "x" }] }).promptSources![0]).toMatchObject({ take: "items", stages: ["keyframe"], level: 1, placement: "end" });
  });
});

describe("forbiddenTerms: exceptions", () => {
  it("what follows 'except' is not a prohibition", async () => {
    const { forbiddenTerms } = await import("../src/text-analysis.js");
    const flat = (t: string) => forbiddenTerms(t).flat();
    expect(flat("No guardrails, fences, walls or barriers along the edge, except the low stone wall at the bend.")).toContain("fence");
    expect(flat("No guardrails, fences, walls or barriers along the edge, except the low stone wall at the bend.")).not.toContain("wall");
    expect(flat("No guardrails, fences or walls along the edge.")).toContain("wall");
    expect(flat("No guardrails or fences along the edge, except the low stone wall at the bend.")).not.toContain("wall");
  });
});
