/**
 * Behavioural coverage: the discovery curve, saturation, and frontier targets.
 *
 * The saturation tests carry the most weight. Calling saturation too eagerly
 * talks someone out of testing that had barely started, which is a worse
 * failure than never calling it at all — so "nothing found, but nothing was
 * ever found" must NOT read as saturated.
 */
import { describe, expect, it } from "vitest";
import { discoveryCurve, detectSaturation, explorationTargets } from "../src/graph/coverage";
import { stateSignature } from "../src/core/state";
import type { RunRecord, StepRecord } from "../src/core/types";

let seq = 0;
function step(
  url: string,
  controls: Array<[string, string]>,
  target?: { role: string; name: string },
): StepRecord {
  return {
    index: seq++,
    elapsedMs: 0,
    preUrl: url,
    perceptionDigest: `d${seq}`,
    state: stateSignature({ url, elements: controls.map(([role, name]) => ({ role, name })) }),
    perception: { title: "t", elementCount: controls.length },
    action: { kind: "click", ref: "f0:e1" },
    ...(target ? { target: { role: target.role, name: target.name } } : {}),
    perturbations: [],
    incidents: { transientMessages: [], dialogs: [], console: [], network: [] },
    result: { ok: true, urlAfter: url },
    tsStart: new Date(0).toISOString(),
    tsEnd: new Date(0).toISOString(),
  } as StepRecord;
}

let clock = 0;
function record(steps: StepRecord[], over: Partial<RunRecord> = {}): RunRecord {
  clock += 1000;
  return {
    formatVersion: 1,
    appbacktestVersion: "test",
    runId: `run-${clock}`,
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
    startedAt: new Date(clock).toISOString(),
    finishedAt: new Date(clock).toISOString(),
    steps,
    observations: [],
    evaluation: { ending: "done" } as RunRecord["evaluation"],
    ...over,
  } as RunRecord;
}

/** A run that visits one distinct screen. */
const visits = (page: string) => record([step(`http://x/${page}`, [["button", "Go"]])]);

describe("discoveryCurve", () => {
  it("attributes new ground to the run that first reached it", () => {
    const curve = discoveryCurve([visits("a"), visits("b"), visits("a")]);
    expect(curve.map((p) => p.newStates)).toEqual([1, 1, 0]);
    expect(curve.map((p) => p.totalStates)).toEqual([1, 2, 2]);
  });

  it("orders by start time, not array order", () => {
    const first = visits("a");
    const second = visits("b");
    const curve = discoveryCurve([second, first]); // deliberately reversed
    expect(curve[0]!.runId).toBe(first.runId);
  });

  it("ignores replays, which re-walk known ground by definition", () => {
    const original = visits("a");
    const replay = record(original.steps, { replayOf: original.runId });
    expect(discoveryCurve([original, replay])).toHaveLength(1);
  });
});

describe("detectSaturation", () => {
  it("refuses to judge before there is a trend", () => {
    const v = detectSaturation(discoveryCurve([visits("a"), visits("b")]));
    expect(v.saturated).toBe(false);
    expect(v.reason).toMatch(/at least 4/);
  });

  it("reports saturation once a trailing window finds nothing new", () => {
    // Explores for three runs, then re-walks known ground three times.
    const runs = [visits("a"), visits("b"), visits("c"), visits("a"), visits("b"), visits("c")];
    const v = detectSaturation(discoveryCurve(runs));
    expect(v.saturated).toBe(true);
    expect(v.newInWindow).toBe(0);
    expect(v.kind).toBe("saturated");
    expect(v.reason).toMatch(/no new states/);
  });

  it("calls a flat, one-screen session narrow rather than saturated", () => {
    // Six runs of the identical screen. Nothing new — but nothing was ever
    // found, so this is "barely started", and saying otherwise would talk
    // someone out of testing further.
    const v = detectSaturation(discoveryCurve(Array.from({ length: 6 }, () => visits("a"))));
    expect(v.saturated).toBe(false);
    expect(v.kind).toBe("narrow");
    expect(v.reason).toMatch(/scenarios are narrow/);
  });

  it("stays unsaturated while new ground is still appearing", () => {
    const runs = ["a", "b", "c", "d", "e"].map(visits);
    const v = detectSaturation(discoveryCurve(runs));
    expect(v.saturated).toBe(false);
    expect(v.newInWindow).toBeGreaterThan(0);
  });
});

describe("explorationTargets", () => {
  it("turns never-activated controls into assignable goals", () => {
    const r = record([
      step("http://x/p", [["button", "Save"], ["button", "Export"]], {
        role: "button",
        name: "Save",
      }),
    ]);
    const targets = explorationTargets([r]);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.control).toBe("button|export");
    // Framed as intent, not as a click to perform — a scripted click would
    // reduce the probe to a macro and skip the getting-lost that finds bugs.
    expect(targets[0]!.goal).toMatch(/find and use "export"/i);
    expect(targets[0]!.goal).not.toMatch(/^click/i);
  });

  it("ranks a control everyone walks past above one barely reached", () => {
    const busy = Array.from({ length: 3 }, () =>
      record([
        step("http://x/busy", [["button", "Go"], ["button", "Ignored"]], {
          role: "button",
          name: "Go",
        }),
      ]),
    );
    const quiet = record([
      step("http://x/quiet", [["button", "Go"], ["button", "Untouched"]], {
        role: "button",
        name: "Go",
      }),
    ]);
    const targets = explorationTargets([...busy, quiet]);
    expect(targets[0]!.route).toBe("/busy");
    expect(targets[0]!.priority).toBeGreaterThan(targets[1]!.priority);
  });

  it("phrases a collapsed data row as a listed item rather than a literal '*'", () => {
    const r = record([
      step("http://x/list", [["link", "Order #1 — Acme, NY → Boston, MA (paid)"]]),
    ]);
    const [target] = explorationTargets([r]);
    expect(target!.goal).toMatch(/one of the listed items/);
    expect(target!.goal).not.toContain("*");
  });
});
