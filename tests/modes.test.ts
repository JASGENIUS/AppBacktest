/**
 * Depth presets.
 *
 * Modes add no capability — they set knobs that already exist. So the things
 * worth testing are the ones a preset could get wrong silently: overriding
 * config the user wrote deliberately, and changing what a run measures without
 * saying so.
 */
import { describe, expect, it } from "vitest";
import { applyMode, describeMode, isTestMode, MODES } from "../src/core/modes";
import type { AppBacktestConfig, ChaosRule } from "../src/core/types";

const config = (over: Partial<AppBacktestConfig> = {}): AppBacktestConfig =>
  ({
    runs: 3,
    chaos: { enabled: false, rules: [] },
    ...over,
  }) as AppBacktestConfig;

describe("isTestMode", () => {
  it("accepts the documented modes and nothing else", () => {
    for (const m of MODES) expect(isTestMode(m)).toBe(true);
    expect(isTestMode("agressive")).toBe(false);
    expect(isTestMode("")).toBe(false);
  });
});

describe("applyMode", () => {
  it("sets the run count for each mode, increasing with depth", () => {
    const runs = MODES.map((m) => applyMode(config(), m).config.runs);
    expect(runs).toEqual([...runs].sort((a, b) => a - b));
    expect(applyMode(config(), "quick").config.runs).toBe(1);
  });

  it("leaves clean conditions alone for quick and standard", () => {
    for (const m of ["quick", "standard"] as const) {
      expect(applyMode(config(), m).config.chaos.enabled).toBe(false);
    }
  });

  it("turns chaos on for deep and havoc", () => {
    for (const m of ["deep", "havoc"] as const) {
      const chaos = applyMode(config(), m).config.chaos;
      expect(chaos.enabled, m).toBe(true);
      expect(chaos.rules.length, m).toBeGreaterThan(0);
    }
  });

  it("targets state-changing requests rather than guessing a URL path", () => {
    // A path guess like "/api/" is wrong on most applications and then does
    // nothing at all, silently. "The request that writes something" is where
    // duplicate submits and lost updates actually live.
    for (const rule of applyMode(config(), "deep").config.chaos.rules) {
      expect(rule.methods).toContain("POST");
      expect(rule.match).toBe("*");
    }
  });

  it("NEVER overrides chaos the user configured themselves", () => {
    // Someone who wrote rules by hand has thought about their app harder than
    // a preset can. Replacing them would change what the run tests.
    const mine: ChaosRule[] = [{ match: "/checkout", effect: "fail" }];
    const applied = applyMode(config({ chaos: { enabled: true, rules: mine } }), "havoc");
    expect(applied.config.chaos.rules).toEqual(mine);
    expect(applied.changes.join(" ")).toMatch(/left as configured/);
  });

  it("reports every change it made, so two runs stay comparable", () => {
    const applied = applyMode(config(), "deep");
    expect(applied.changes.join(" ")).toMatch(/runs: 3 → 6/);
    expect(applied.changes.join(" ")).toMatch(/chaos: on/);
  });

  it("does not mutate the config it was given", () => {
    const original = config();
    applyMode(original, "havoc");
    expect(original.runs).toBe(3);
    expect(original.chaos.enabled).toBe(false);
  });

  it("describes every mode in plain language", () => {
    for (const m of MODES) expect(describeMode(m).length).toBeGreaterThan(10);
  });
});
