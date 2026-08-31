/**
 * Performance findings.
 *
 * Two failures matter in opposite directions. Reporting our own injected
 * latency as the app being slow is the harness blaming the app for its own
 * work. Never reporting anything makes the feature decorative. Both are
 * asserted here, because a check that cannot fail is not a check.
 */
import { describe, expect, it } from "vitest";
import { buildPerformanceFindings } from "../src/findings/performance";
import type { NetworkEntry, RunRecord, StepRecord } from "../src/core/types";

let n = 0;
function step(network: NetworkEntry[]): StepRecord {
  return {
    index: n++,
    elapsedMs: 0,
    preUrl: "http://x/p",
    perceptionDigest: `d${n}`,
    perception: { title: "t", elementCount: 1 },
    action: { kind: "click", ref: "f0:e1" },
    perturbations: [],
    incidents: {
      transientMessages: [],
      dialogs: [],
      consoleDelta: [],
      networkDelta: network,
    },
    result: { ok: true, urlAfter: "http://x/p" },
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

const slow = (ms: number, extra: Partial<NetworkEntry> = {}): NetworkEntry => ({
  method: "POST",
  url: "http://x/api/orders",
  status: 0,
  durationMs: ms,
  ...extra,
});

const build = (records: RunRecord[]) =>
  buildPerformanceFindings({
    records,
    replay: { beforeMs: 0, afterMs: 0 },
    runDirOf: (r) => `runs/${r.runId}`,
  });

describe("buildPerformanceFindings", () => {
  it("reports an endpoint that is repeatedly slow", () => {
    const findings = build([record([step([slow(2200)])]), record([step([slow(2400)])])]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("performance");
    expect(findings[0]!.title).toMatch(/POST \/api\/orders/);
    expect(findings[0]!.observed).toMatch(/median/);
  });

  it("NEVER reports latency this harness injected", () => {
    // Chaos deliberately delays requests. Reporting that back as "your API is
    // slow" would be the tool blaming the app for its own work.
    const findings = build([
      record([step([slow(4000, { injected: true })])]),
      record([step([slow(4000, { injected: true })])]),
    ]);
    expect(findings).toEqual([]);
  });

  it("ignores a single slow response", () => {
    // One cold start or GC pause is an anecdote, not a performance problem.
    expect(build([record([step([slow(5000)])])])).toEqual([]);
  });

  it("ignores requests that were never slow", () => {
    expect(build([record([step([slow(120)])]), record([step([slow(90)])])])).toEqual([]);
  });

  it("groups by route shape, so record ids do not fragment the finding", () => {
    const findings = build([
      record([step([slow(2000, { url: "http://x/api/orders/1" })])]),
      record([step([slow(2100, { url: "http://x/api/orders/2" })])]),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.title).toMatch(/:id/);
  });

  it("uses the median, so one outlier cannot manufacture a finding", () => {
    // Two fast calls and one enormous one is a healthy endpoint with a blip.
    expect(build([record([step([slow(100), slow(120), slow(30000)])])])).toEqual([]);
  });

  it("rates a three-second endpoint higher than a one-second one", () => {
    const mild = build([record([step([slow(1200)])]), record([step([slow(1300)])])]);
    const bad = build([record([step([slow(4000)])]), record([step([slow(4200)])])]);
    expect(mild[0]!.severity).toBe("low");
    expect(bad[0]!.severity).toBe("medium");
    expect(bad[0]!.userImpact).toMatch(/retry/);
  });

  it("skips replays, which re-walk timings already counted", () => {
    const orig = record([step([slow(2000)])]);
    const replay = record([step([slow(2000)])], { replayOf: orig.runId });
    expect(build([orig, replay])).toEqual([]); // only one original → below threshold
  });

  it("derives confidence from repetition, never from an opinion", () => {
    const few = build([record([step([slow(2000)])]), record([step([slow(2000)])])]);
    const many = build([
      record([step([slow(2000), slow(2100), slow(2200)])]),
      record([step([slow(2000), slow(2100)])]),
      record([step([slow(2050)])]),
    ]);
    expect(many[0]!.confidence).toBeGreaterThan(few[0]!.confidence);
  });
});
