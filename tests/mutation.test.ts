/**
 * Behavioural mutation.
 *
 * The properties that matter: a mutation must stay executable (targets by role
 * and name, never by a recorded ref), it must actually differ from the path it
 * came from, and selection must be reproducible from a seed. A mutation set
 * that is not reproducible cannot become a regression fixture, which is the
 * whole point of generating them.
 */
import { describe, expect, it } from "vitest";
import {
  decisionOf,
  generateMutations,
  pathOf,
  selectMutations,
  toFixture,
} from "../src/mutation";
import { Rng } from "../src/core/rng";
import type { AgentAction, RunRecord, StepRecord } from "../src/core/types";

let n = 0;
function step(action: AgentAction, target?: { role: string; name: string }): StepRecord {
  return {
    index: n++,
    elapsedMs: 0,
    preUrl: "http://x/p",
    perceptionDigest: `d${n}`,
    perception: { title: "t", elementCount: 2 },
    action,
    ...(target ? { target: { role: target.role, name: target.name } } : {}),
    perturbations: [],
    incidents: { transientMessages: [], dialogs: [], console: [], network: [] },
    result: { ok: true, urlAfter: "http://x/p" },
    tsStart: new Date(0).toISOString(),
    tsEnd: new Date(0).toISOString(),
  } as StepRecord;
}

function record(steps: StepRecord[]): RunRecord {
  return {
    formatVersion: 1,
    appbacktestVersion: "test",
    runId: "run-src",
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
  } as RunRecord;
}

const CLICK = (ref = "f0:e1"): AgentAction => ({ kind: "click", ref });
const TYPE = (text: string, ref = "f0:e2"): AgentAction => ({ kind: "type", ref, text });

/** A realistic little path: fill a field, then commit. */
const basePath = () =>
  record([
    step(TYPE("Delivered to dock 4"), { role: "textbox", name: "Delivery notes" }),
    step(CLICK(), { role: "button", name: "Upload POD" }),
    step({ kind: "done", outcome: "success", summary: "did it" }),
  ]);

describe("decisionOf", () => {
  it("targets by role and name, never by the recorded ref", () => {
    // A recorded ref is only meaningful for the perception that produced it;
    // reusing one against a changed page clicks whatever now holds that slot.
    const d = decisionOf(step(CLICK("f0:e7"), { role: "button", name: "Save" }));
    expect(d!.ref).toEqual({ role: "button", nameContains: "Save" });
    expect(JSON.stringify(d)).not.toContain("f0:e7");
  });

  it("drops steps that cannot be aimed at", () => {
    expect(decisionOf(step(CLICK()))).toBeNull(); // element action, no identity
    expect(decisionOf(step({ kind: "done", outcome: "success", summary: "" }))).toBeNull();
  });

  it("keeps the payload of non-element actions", () => {
    expect(decisionOf(step({ kind: "press", key: "Escape" }))).toEqual({
      kind: "press",
      key: "Escape",
    });
  });
});

describe("generateMutations", () => {
  it("double-fires a committing action, and only a committing one", () => {
    const kinds = generateMutations(basePath())
      .filter((m) => m.kind === "repeat_action")
      .map((m) => m.description);
    expect(kinds).toHaveLength(1);
    expect(kinds[0]).toMatch(/Upload POD.*twice/i);
  });

  it("produces input mutations only for typed fields", () => {
    const inputKinds = generateMutations(basePath())
      .filter((m) => ["empty_input", "oversized_input", "unicode_input"].includes(m.kind))
      .map((m) => m.kind);
    expect(new Set(inputKinds)).toEqual(
      new Set(["empty_input", "oversized_input", "unicode_input"]),
    );
    // Two decisions in the path, only one of them a type.
    expect(inputKinds).toHaveLength(3);
  });

  it("every mutation actually differs from the path it came from", () => {
    const { decisions } = pathOf(basePath());
    const original = JSON.stringify(decisions);
    for (const m of generateMutations(basePath())) {
      expect(JSON.stringify(m.decisions), m.kind).not.toBe(original);
    }
  });

  it("never emits an empty path", () => {
    for (const m of generateMutations(basePath())) {
      expect(m.decisions.length, m.kind).toBeGreaterThan(0);
    }
  });

  it("returns nothing for a path with no aimable steps", () => {
    expect(generateMutations(record([step(CLICK())]))).toEqual([]);
  });
});

describe("selectMutations", () => {
  it("is reproducible from a seed", () => {
    const all = generateMutations(basePath());
    const a = selectMutations(all, new Rng("seed-1"), 5).map((m) => m.kind + m.at);
    const b = selectMutations(all, new Rng("seed-1"), 5).map((m) => m.kind + m.at);
    expect(a).toEqual(b);
  });

  it("spreads across kinds before repeating one", () => {
    // Ten variations of "click twice" explore far less than one each of ten
    // kinds — the goal is behavioural coverage, not volume.
    const picked = selectMutations(generateMutations(basePath()), new Rng("s"), 5);
    expect(new Set(picked.map((m) => m.kind)).size).toBe(picked.length);
  });

  it("never returns more than asked, or duplicates", () => {
    const picked = selectMutations(generateMutations(basePath()), new Rng("s"), 3);
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
  });

  it("stops cleanly when the pool is smaller than the limit", () => {
    const all = generateMutations(basePath());
    expect(selectMutations(all, new Rng("s"), 999).length).toBeLessThanOrEqual(all.length);
  });
});

describe("toFixture", () => {
  it("terminates the path so the run ends rather than exhausting its budget", () => {
    // Without a trailing done(), the probe burns its step budget and the run
    // reads as "ran out of patience" instead of "finished — here is the state".
    const [m] = generateMutations(basePath());
    const fixture = toFixture(m!);
    const last = fixture.decisions[fixture.decisions.length - 1]!;
    expect(last.kind).toBe("done");
    expect(last.outcome).toBe("unsure");
  });
});
