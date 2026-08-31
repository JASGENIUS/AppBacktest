/**
 * Visual / layout findings.
 *
 * The risk here is noise. A false visual finding costs a developer a trip to a
 * screenshot to discover nothing is wrong, and a few of those and nobody reads
 * the section again — so the grouping and the sighting threshold matter more
 * than the detection itself.
 */
import { describe, expect, it } from "vitest";
import { buildVisualFindings } from "../src/findings/visual";
import type { LayoutIssue, RunRecord, StepRecord } from "../src/core/types";

let n = 0;
function step(url: string, layout: LayoutIssue[]): StepRecord {
  return {
    index: n++,
    elapsedMs: 0,
    preUrl: url,
    perceptionDigest: `d${n}`,
    perception: { title: "t", elementCount: 1, ...(layout.length ? { layout } : {}) },
    action: { kind: "click", ref: "f0:e1" },
    perturbations: [],
    incidents: { transientMessages: [], dialogs: [], consoleDelta: [], networkDelta: [] },
    result: { ok: true, urlAfter: url },
    tsStart: new Date(0).toISOString(),
    tsEnd: new Date(0).toISOString(),
  } as unknown as StepRecord;
}

let id = 0;
function record(steps: StepRecord[], over: Partial<RunRecord> = {}): RunRecord {
  return {
    formatVersion: 1,
    appbacktestVersion: "test",
    runId: `run-${id++}`,
    seed: "1",
    subSeed: "1",
    scenarioKey: "s",
    personaKey: "p",
    goal: "g",
    world: { persona: {} as RunRecord["world"]["persona"] },
    provider: { type: "fixture" },
    app: { name: "a", url: "http://x" },
    configHash: "h",
    checks: [],
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(0).toISOString(),
    steps,
    observations: [],
    evaluation: { ending: "done" } as RunRecord["evaluation"],
    ...over,
  } as RunRecord;
}

const overlap = (detail = '"A" overlaps "B"'): LayoutIssue => ({
  kind: "text_overlap",
  detail,
  element: "A",
});

const build = (records: RunRecord[]) =>
  buildVisualFindings({ records, runDirOf: (r) => `runs/${r.runId}` });

describe("buildVisualFindings", () => {
  it("reports a defect seen more than once", () => {
    const f = build([record([step("http://x/cart", [overlap()]), step("http://x/cart", [overlap()])])]);
    expect(f).toHaveLength(1);
    expect(f[0]!.category).toBe("visual_bug");
    expect(f[0]!.title).toMatch(/overlaps other text on \/cart/i);
  });

  it("ignores a single sighting", () => {
    // One measurement can land mid-animation, before a layout settles.
    expect(build([record([step("http://x/cart", [overlap()])])])).toEqual([]);
  });

  it("says nothing about a clean page", () => {
    expect(build([record([step("http://x/ok", []), step("http://x/ok", [])])])).toEqual([]);
  });

  it("groups one defect across many screens instead of repeating it", () => {
    // A header overlapping its nav everywhere is one defect, not twenty.
    const steps = Array.from({ length: 6 }, () => step("http://x/orders/1", [overlap()]));
    const f = build([record(steps)]);
    expect(f).toHaveLength(1);
    expect(f[0]!.observed).toMatch(/6 time/);
  });

  it("treats the same defect on different routes as different findings", () => {
    const f = build([
      record([step("http://x/a", [overlap()]), step("http://x/a", [overlap()])]),
      record([step("http://x/b", [overlap()]), step("http://x/b", [overlap()])]),
    ]);
    expect(f).toHaveLength(2);
  });

  it("collapses record ids in the route, so /orders/1 and /orders/2 are one screen", () => {
    const f = build([
      record([step("http://x/orders/1", [overlap()])]),
      record([step("http://x/orders/2", [overlap()])]),
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]!.title).toMatch(/:id/);
  });

  it("rates an unreachable control above cosmetic problems", () => {
    // A control nobody can reach is a functional loss, not a visual nicety.
    const off = build([
      record([
        step("http://x/p", [{ kind: "offscreen_control", detail: "d", element: "Buy" }]),
        step("http://x/p", [{ kind: "offscreen_control", detail: "d", element: "Buy" }]),
      ]),
    ]);
    const small = build([
      record([
        step("http://x/p", [{ kind: "tiny_text", detail: "d", element: "t" }]),
        step("http://x/p", [{ kind: "tiny_text", detail: "d", element: "t" }]),
      ]),
    ]);
    expect(off[0]!.severity).toBe("high");
    expect(small[0]!.severity).toBe("low");
  });

  it("skips replays, which re-measure a layout already counted", () => {
    const orig = record([step("http://x/p", [overlap()]), step("http://x/p", [overlap()])]);
    const rep = record(orig.steps, { replayOf: orig.runId });
    expect(build([orig, rep])[0]!.observed).toMatch(/2 time/);
  });

  it("keeps evidence verbatim rather than paraphrasing it", () => {
    const f = build([
      record([
        step("http://x/p", [overlap('"Total" overlaps "Shipping"')]),
        step("http://x/p", [overlap('"Total" overlaps "Shipping"')]),
      ]),
    ]);
    expect(f[0]!.evidence).toContain('"Total" overlaps "Shipping"');
  });
});
