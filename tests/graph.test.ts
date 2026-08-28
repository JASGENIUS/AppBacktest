/**
 * State graph construction.
 *
 * The graph exists to answer "what has this population not tried?". Two things
 * can destroy that: counting replays as exploration (inflating coverage), and
 * letting content variation mint new states (so nothing is ever revisited and
 * every run looks like fresh territory).
 */
import { describe, expect, it } from "vitest";
import { buildStateGraph, summarizeCoverage } from "../src/graph";
import { stateSignature } from "../src/core/state";
import type { RunRecord, StepRecord } from "../src/core/types";

let n = 0;
function step(
  url: string,
  controls: Array<[string, string]>,
  action: StepRecord["action"],
  target?: { role: string; name: string },
  ok = true,
): StepRecord {
  return {
    index: n++,
    elapsedMs: 0,
    preUrl: url,
    perceptionDigest: `d${n}`,
    state: stateSignature({ url, elements: controls.map(([role, name]) => ({ role, name })) }),
    perception: { title: "t", elementCount: controls.length },
    action,
    ...(target ? { target: { role: target.role, name: target.name } as StepRecord["target"] } : {}),
    perturbations: [],
    incidents: { transientMessages: [], dialogs: [], console: [], network: [] },
    result: { ok, urlAfter: url },
    tsStart: new Date(0).toISOString(),
    tsEnd: new Date(0).toISOString(),
  } as StepRecord;
}

function record(steps: StepRecord[], over: Partial<RunRecord> = {}): RunRecord {
  return {
    formatVersion: 1,
    appbacktestVersion: "test",
    runId: `run-${Math.random().toString(36).slice(2, 8)}`,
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

const CLICK = { kind: "click", ref: "f0:e1" } as StepRecord["action"];

describe("buildStateGraph", () => {
  it("collapses the same screen across runs into one node", () => {
    const page = (): StepRecord[] => [
      step("http://x/loads", [["link", "Load #1"]], CLICK, { role: "link", name: "Load #1" }),
      step("http://x/loads/1", [["button", "Upload POD"]], CLICK, {
        role: "button",
        name: "Upload POD",
      }),
    ];
    const g = buildStateGraph([record(page()), record(page())]);
    expect(g.nodes.size).toBe(2);
    // Both runs walked the same edge, so it is one edge seen twice.
    expect([...g.edges.values()][0]!.count).toBe(2);
  });

  it("does not count replays as exploration", () => {
    // A replay re-drives a recorded trace. Counting it would make a state look
    // better explored than any probe actually made it.
    const steps = [step("http://x/a", [["button", "Go"]], CLICK, { role: "button", name: "Go" })];
    const g = buildStateGraph([record(steps), record(steps, { replayOf: "run-original" })]);
    expect([...g.nodes.values()][0]!.visits).toBe(1);
  });

  it("reports controls that no probe ever activated as the frontier", () => {
    const g = buildStateGraph([
      record([
        step("http://x/p", [["button", "Save"], ["button", "Delete"]], CLICK, {
          role: "button",
          name: "Save",
        }),
      ]),
    ]);
    expect(g.unexplored.map((u) => u.control)).toEqual(["button|delete"]);
  });

  it("marks a state terminal only when the run did not finish", () => {
    const s = [step("http://x/stuck", [["button", "Retry"]], CLICK)];
    const finished = buildStateGraph([record(s)]);
    expect([...finished.nodes.values()][0]!.terminal).toBe(false);

    const abandoned = buildStateGraph([
      record(s, { evaluation: { ending: "max_steps" } as RunRecord["evaluation"] }),
    ]);
    expect([...abandoned.nodes.values()][0]!.terminal).toBe(true);
  });

  it("counts a failed action against its edge", () => {
    const g = buildStateGraph([
      record([
        step("http://x/a", [["button", "Go"]], CLICK, { role: "button", name: "Go" }, false),
        step("http://x/b", [["button", "Done"]], CLICK),
      ]),
    ]);
    expect([...g.edges.values()][0]!.failures).toBe(1);
  });

  it("ignores records written before state signatures existed", () => {
    const legacy = record([{ ...step("http://x/a", [], CLICK), state: undefined } as StepRecord]);
    expect(buildStateGraph([legacy]).nodes.size).toBe(0);
  });

  it("does NOT explode when a list renders different rows between runs", () => {
    // The real-world stress case: the same list screen, different data. If
    // each row's label contributes identity, every run discovers a brand new
    // state and coverage never converges.
    const listWith = (rows: string[]): StepRecord[] => [
      step(
        "http://x/loads",
        [["button", "New load"], ...rows.map((r) => ["link", r] as [string, string])],
        CLICK,
      ),
    ];
    const g = buildStateGraph([
      record(listWith(["Load #1 — Gary, IN → Fort Wayne, IN"])),
      record(listWith(["Load #2 — Toledo, OH → Columbus, OH"])),
    ]);
    expect(summarizeCoverage(g).states).toBe(1);
  });
});
