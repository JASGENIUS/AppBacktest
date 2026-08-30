/**
 * Test depth (spec §21).
 *
 * Nobody wants to choose a population size, a chaos rule set and a run count
 * before they can find out whether their signup form works. Modes are presets
 * over knobs that already exist — they add no new capability, they just make
 * the existing ones reachable without a config session.
 *
 * The chaos presets are deliberately app-agnostic: they target **state-changing
 * requests** (POST/PUT/PATCH/DELETE) rather than a `/api/` path, because a
 * path guess is wrong on most applications and silently does nothing, whereas
 * "the request that writes something" is where duplicate submissions,
 * lost updates and retry bugs actually live.
 */

import type { AppBacktestConfig, ChaosRule } from "./types";

export type TestMode = "quick" | "standard" | "deep" | "havoc";

export const MODES: TestMode[] = ["quick", "standard", "deep", "havoc"];

const WRITES = ["POST", "PUT", "PATCH", "DELETE"];

export interface ModePreset {
  runs: number;
  chaosRules: ChaosRule[];
  summary: string;
}

const PRESETS: Record<TestMode, ModePreset> = {
  quick: {
    runs: 1,
    chaosRules: [],
    summary: "one probe, clean conditions — the fastest useful signal",
  },
  standard: {
    runs: 3,
    chaosRules: [],
    summary: "a few probes, clean conditions",
  },
  deep: {
    runs: 6,
    chaosRules: [
      // Enough delay for an impatient persona to give up waiting and click
      // again — the condition, not the bug.
      { match: "*", effect: "delay", delayMs: 2000, methods: WRITES },
    ],
    summary: "more probes, and writes held long enough to test patience",
  },
  havoc: {
    runs: 10,
    chaosRules: [
      { match: "*", effect: "status", status: 500, probability: 0.15, methods: WRITES },
      { match: "*", effect: "delay", delayMs: 3000, methods: WRITES },
    ],
    summary: "many probes; writes sometimes fail outright, and otherwise crawl",
  },
};

export function isTestMode(value: string): value is TestMode {
  return (MODES as string[]).includes(value);
}

export interface ModeApplication {
  mode: TestMode;
  /** Human-readable lines describing exactly what the mode changed. */
  changes: string[];
  config: AppBacktestConfig;
}

/**
 * Apply a mode, returning a new config and a description of what it did.
 *
 * Explicitly configured chaos always wins: someone who wrote chaos rules by
 * hand has thought about their application harder than a preset can, and
 * silently replacing their rules with generic ones would change what the run
 * tests without saying so.
 */
export function applyMode(config: AppBacktestConfig, mode: TestMode): ModeApplication {
  const preset = PRESETS[mode];
  const changes: string[] = [`runs: ${config.runs} → ${preset.runs}`];

  const hasOwnChaos = config.chaos.enabled && config.chaos.rules.length > 0;
  let chaos = config.chaos;

  if (preset.chaosRules.length === 0) {
    if (hasOwnChaos) changes.push("chaos: left as configured");
  } else if (hasOwnChaos) {
    changes.push(`chaos: left as configured (${config.chaos.rules.length} rule(s) of your own)`);
  } else {
    chaos = { enabled: true, rules: preset.chaosRules };
    changes.push(`chaos: on — ${describeRules(preset.chaosRules)}`);
  }

  return {
    mode,
    changes,
    config: { ...config, runs: preset.runs, chaos },
  };
}

export function describeMode(mode: TestMode): string {
  return PRESETS[mode].summary;
}

function describeRules(rules: ChaosRule[]): string {
  return rules
    .map((r) => {
      const scope = r.methods ? r.methods.join("/") : "all requests";
      const chance = r.probability !== undefined ? ` ${Math.round(r.probability * 100)}% of the time` : "";
      switch (r.effect) {
        case "delay":
          return `${scope} held ${r.delayMs}ms${chance}`;
        case "status":
          return `${scope} return ${r.status}${chance}`;
        case "fail":
          return `${scope} fail${chance}`;
        case "offline":
          return `${scope} offline${chance}`;
      }
    })
    .join("; ");
}
