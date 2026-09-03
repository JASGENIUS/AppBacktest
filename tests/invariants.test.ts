/**
 * Rules that must hold on EVERY run, not once per scenario.
 *
 * A check written into a scenario answers a question about that scenario. Some
 * things are not scenario-shaped: "no customer can ever read another
 * customer's orders" is true of the checkout flow, the settings page and the
 * password reset alike, and writing it into all three means it is missing from
 * the fourth somebody adds next month.
 *
 * That gap is where authorization bugs live, which is why this is the one
 * security-shaped feature the tool builds: an invariant asserted against the
 * DATABASE is a BOLA test the application cannot talk its way out of.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config";
import { generateWorld } from "../src/core/worldgen";
import { runChecks, evaluate } from "../src/evaluators/index";
import type { BrowserDriver, CheckResult, Perception } from "../src/core/types";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function writeConfig(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "abt-inv-"));
  dirs.push(dir);
  const p = join(dir, "appbacktest.yaml");
  writeFileSync(p, body);
  return p;
}

const BASE = `
app: { name: T, url: "http://localhost:1" }
provider: { type: fixture, path: ./f.json }
personas:
  p: { patience: low }
`;

const TWO_SCENARIOS = `
scenarios:
  checkout:
    persona: p
    goal: "buy the thing"
    checks:
      - { type: text, contains: "ok" }
  settings:
    persona: p
    goal: "change the email"
    checks:
      - { type: text, contains: "saved" }
`;

// ---------------------------------------------------------------------------
// Applied to every run
// ---------------------------------------------------------------------------

describe("invariants in the world plan", () => {
  const cfgPath = () =>
    writeConfig(`${BASE}
invariants:
  - name: no customer can read another customer's orders
    check: { type: db, query: "select count(*) from leaked_orders", equals: 0 }
${TWO_SCENARIOS}`);

  it("attaches every invariant to every run, in every scenario", () => {
    const world = generateWorld(loadConfig(cfgPath()), "seed1");
    expect(world.runs).toHaveLength(2);
    for (const run of world.runs) {
      expect(run.invariants).toHaveLength(1);
      expect(run.invariants![0]!.name).toBe("no customer can read another customer's orders");
    }
  });

  it("leaves the scenario's own checks untouched", () => {
    const world = generateWorld(loadConfig(cfgPath()), "seed1");
    const checkout = world.runs.find((r) => r.scenarioKey === "checkout")!;
    expect(checkout.checks).toEqual([{ type: "text", contains: "ok" }]);
  });

  it("is absent, not empty, when no invariants are configured", () => {
    const world = generateWorld(loadConfig(writeConfig(`${BASE}${TWO_SCENARIOS}`)), "seed1");
    expect(world.runs[0]!.invariants).toBeUndefined();
  });

  it("requires a name, so a violation can be reported as the rule it broke", () => {
    expect(() =>
      loadConfig(
        writeConfig(`${BASE}
invariants:
  - check: { type: text, contains: "x" }
${TWO_SCENARIOS}`),
      ),
    ).toThrow(/name/i);
  });

  it("rejects an unparseable check the same way a scenario check is rejected", () => {
    expect(() =>
      loadConfig(
        writeConfig(`${BASE}
invariants:
  - name: bad one
    check: { type: db, query: "delete from orders", count: 0 }
${TWO_SCENARIOS}`),
      ),
    ).toThrow(/never writes to your database/i);
  });
});

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function makeDriver(text: string): BrowserDriver {
  const perception: Perception = { url: "http://app.local/", title: "App", textDigest: "", elements: [] };
  return {
    start: async () => {},
    perceive: async () => perception,
    describeRef: () => undefined,
    resolveLocator: async () => undefined,
    act: async () => ({ ok: true, urlAfter: "http://app.local/", perturbations: [] }),
    screenshot: async () => {},
    drainIncidents: () => ({
      consoleDelta: [],
      networkDelta: [],
      transientMessages: [],
      transientEvents: [],
      dialogs: [],
      tabSwitched: false,
    }),
    drainChaos: () => [],
    visibleText: async () => text,
    currentUrl: () => "http://app.local/",
    contextGet: async () => ({ status: 200, body: "{}" }),
    readStorage: async () => ({ found: false, value: undefined }),
    close: async () => {},
  };
}

const FAST = { settleMs: 0, pollMs: 1 };

describe("invariant results", () => {
  it("are evaluated alongside the scenario's checks and carry the rule's name", async () => {
    const results = await runChecks([{ type: "text", contains: "ok" }], makeDriver("ok"), "http://app.local", {
      ...FAST,
      invariants: [{ name: "never shows a stack trace", check: { type: "no_text", contains: "Traceback" } }],
    });
    expect(results).toHaveLength(2);
    expect(results[0]!.invariant).toBeUndefined();
    expect(results[1]!.invariant).toBe("never shows a stack trace");
    expect(results[1]!.passed).toBe(true);
  });

  it("a broken invariant fails the run even when every scenario check passed", async () => {
    const results = await runChecks([{ type: "text", contains: "ok" }], makeDriver("ok Traceback"), "http://app.local", {
      ...FAST,
      invariants: [{ name: "never shows a stack trace", check: { type: "no_text", contains: "Traceback" } }],
    });
    const verdict = evaluate({
      checkResults: results,
      ending: "done",
      belief: { outcome: "success", summary: "did it" },
      observations: [],
      setupFailed: false,
    });
    expect(verdict.verdict).toBe("FAIL");
    expect(verdict.failureKind).toBe("assertion");
    // The agent believed it worked and a rule says otherwise — the headline signal.
    expect(verdict.discrepancy).toBe(true);
  });

  it("names the broken rule in the result, not just the check shape", async () => {
    const results: CheckResult[] = await runChecks([], makeDriver("Traceback"), "http://app.local", {
      ...FAST,
      invariants: [{ name: "never shows a stack trace", check: { type: "no_text", contains: "Traceback" } }],
    });
    expect(results[0]!.passed).toBe(false);
    expect(results[0]!.invariant).toBe("never shows a stack trace");
  });
});

// ---------------------------------------------------------------------------
// Per-scenario runs
// ---------------------------------------------------------------------------

describe("per-scenario runs", () => {
  it("lets one scenario get more probes than the rest", () => {
    const world = generateWorld(
      loadConfig(
        writeConfig(`${BASE}
runs: 2
scenarios:
  checkout:
    persona: p
    goal: "buy the thing"
    runs: 5
    checks: [{ type: text, contains: "ok" }]
  settings:
    persona: p
    goal: "change the email"
    checks: [{ type: text, contains: "saved" }]
`),
      ),
      "seed1",
    );
    expect(world.runs.filter((r) => r.scenarioKey === "checkout")).toHaveLength(5);
    expect(world.runs.filter((r) => r.scenarioKey === "settings")).toHaveLength(2);
  });

  it("keeps sub-seeds keyed on scenario and index, so runs stay independently reproducible", () => {
    const world = generateWorld(
      loadConfig(
        writeConfig(`${BASE}
scenarios:
  checkout:
    persona: p
    goal: "buy the thing"
    runs: 3
    checks: [{ type: text, contains: "ok" }]
`),
      ),
      "seed1",
    );
    expect(world.runs.map((r) => r.subSeed)).toEqual([
      "seed1:checkout:0",
      "seed1:checkout:1",
      "seed1:checkout:2",
    ]);
  });
});
