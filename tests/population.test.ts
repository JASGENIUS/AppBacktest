/**
 * Population reporting.
 *
 * The value is entirely in the cohort split. An app that 100% of careful
 * readers complete and 50% of skimmers abandon does not have a 75% success
 * rate — it has a reading problem, and the average is what hides it. So the
 * tests are mostly about when NOT to print: a single cohort, or a band that
 * contains everyone, teaches nothing the overall number did not.
 */
import { describe, expect, it } from "vitest";
import { buildPopulation, renderPopulation } from "../src/reporting/population";
import type { ResolvedPersona, RunEnding, RunRecord } from "../src/core/types";

let id = 0;
function run(
  personaKey: string,
  persona: Partial<ResolvedPersona>,
  ending: RunEnding,
  verdict: "PASS" | "FAIL" = ending === "done" ? "PASS" : "FAIL",
  over: Partial<RunRecord> = {},
): RunRecord {
  return {
    formatVersion: 1,
    appbacktestVersion: "test",
    runId: `run-${id++}`,
    seed: "1",
    subSeed: "1",
    scenarioKey: "s",
    personaKey,
    goal: "g",
    world: {
      persona: {
        device: "desktop",
        patience: "normal",
        maxSteps: 20,
        doubleClickChance: 0,
        uploadSizeKB: 200,
        readingTendency: 1,
        errorRecovery: 1,
        traits: [],
        ...persona,
      } as ResolvedPersona,
    },
    provider: { type: "fixture" },
    app: { name: "a", url: "http://x" },
    configHash: "h",
    checks: [],
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(0).toISOString(),
    steps: [],
    observations: [],
    evaluation: { ending, verdict } as RunRecord["evaluation"],
    ...over,
  } as RunRecord;
}

describe("buildPopulation", () => {
  it("splits completion by persona", () => {
    const pop = buildPopulation([
      run("careful", { readingTendency: 1 }, "done"),
      run("careful", { readingTendency: 1 }, "done"),
      run("skimmer", { readingTendency: 0.1 }, "gave_up"),
      run("skimmer", { readingTendency: 0.1 }, "done"),
    ]);
    const byName = Object.fromEntries(pop.byPersona.map((c) => [c.name, c.completionRate]));
    expect(byName["careful"]).toBe(1);
    expect(byName["skimmer"]).toBe(0.5);
  });

  it("orders cohorts worst-first, because that is the one to act on", () => {
    const pop = buildPopulation([
      run("good", {}, "done"),
      run("bad", {}, "gave_up"),
    ]);
    expect(pop.byPersona[0]!.name).toBe("bad");
  });

  it("counts abandonment separately from failure", () => {
    // Walking away and being told something untrue are different problems.
    const pop = buildPopulation([run("p", {}, "gave_up"), run("p", {}, "max_steps")]);
    expect(pop.byPersona[0]!.abandoned).toBe(1);
    expect(pop.byPersona[0]!.ranOutOfSteps).toBe(1);
  });

  it("ignores replays, which are re-executions rather than users", () => {
    const orig = run("p", {}, "done");
    const rep = run("p", {}, "done", "PASS", { replayOf: orig.runId });
    expect(buildPopulation([orig, rep]).totalRuns).toBe(1);
  });

  it("drops a trait band that contains everyone", () => {
    // "on desktop: 50%" when everyone is on desktop repeats the overall number
    // while looking like a finding about desktop users.
    const pop = buildPopulation([
      run("p", { device: "desktop" }, "done"),
      run("p", { device: "desktop" }, "gave_up"),
    ]);
    expect(pop.byTrait.find((c) => c.name === "on mobile")).toBeUndefined();
  });

  it("keeps a trait band that genuinely divides the population", () => {
    const pop = buildPopulation([
      run("p", { readingTendency: 1 }, "done"),
      run("p", { readingTendency: 0.1 }, "gave_up"),
    ]);
    expect(pop.byTrait.map((c) => c.name)).toContain("skims the page");
  });
});

describe("renderPopulation", () => {
  it("says nothing when there is only one cohort to compare", () => {
    const pop = buildPopulation([run("only", {}, "done"), run("only", {}, "done")]);
    expect(renderPopulation(pop)).toBe("");
  });

  it("calls out a large gap between best and worst", () => {
    const out = renderPopulation(
      buildPopulation([
        run("careful", { readingTendency: 1 }, "done"),
        run("careful", { readingTendency: 1 }, "done"),
        run("skimmer", { readingTendency: 0.1 }, "gave_up"),
        run("skimmer", { readingTendency: 0.1 }, "gave_up"),
      ]),
    );
    expect(out).toMatch(/the average hides that gap/);
  });

  it("keeps the two groupings apart, because they are the same runs counted twice", () => {
    // Printed as one list, 6 runs split two ways looks like 12 runs.
    const out = renderPopulation(
      buildPopulation([
        run("careful", { readingTendency: 1 }, "done"),
        run("hurried", { readingTendency: 0.2 }, "gave_up"),
      ]),
    );
    expect(out).toMatch(/by persona/);
    expect(out).toMatch(/by behaviour — the same 2 runs, grouped differently/);
  });

  it("never states a gap between a persona and a trait band", () => {
    // A trait band overlaps the personas inside it; comparing across the two
    // groupings reports a gap between a group and part of itself.
    const out = renderPopulation(
      buildPopulation([
        run("everyone", { readingTendency: 1, patience: "high" }, "done"),
        run("everyone", { readingTendency: 0.1, patience: "low" }, "gave_up"),
      ]),
    );
    // One persona here, so any gap sentence must be drawn from the trait bands.
    expect(out).not.toMatch(/"everyone" completed/);
    expect(out).toMatch(/"(skims the page|impatient)" completed/);
  });

  it("always labels the numbers as synthetic", () => {
    // Quoting a simulated rate as a real one is the most damaging thing this
    // report could teach someone to do.
    const out = renderPopulation(
      buildPopulation([run("a", {}, "done"), run("b", {}, "gave_up")]),
    );
    expect(out).toMatch(/Simulated users/);
  });

  it("says nothing at all for an empty population", () => {
    expect(renderPopulation(buildPopulation([]))).toBe("");
  });
});
