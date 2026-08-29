/**
 * Environmental chaos (spec §10).
 *
 * People do not use software under laboratory conditions. Requests are slow,
 * APIs return 500s, connections drop mid-submit. Most of the interesting
 * failures in a web application are not "the code is wrong" but "the code is
 * right and the network was not", and no amount of clicking a healthy app will
 * surface them.
 *
 * The point is not chaos for its own sake. It is that chaos *composes with the
 * persona*: an impatient probe plus a two-second API delay produces a genuine
 * double-submit, on an application nobody sabotaged. The bug was always there;
 * the conditions to reveal it were missing.
 *
 * Reproducibility is the constraint that shapes everything here. A finding that
 * only happens sometimes is not a finding you can hand to a developer, so every
 * decision is drawn from a seeded stream keyed on stable request identity, and
 * recorded so replay can force the identical conditions with no randomness at
 * all.
 */

import type { RngLike } from "../core/types";

export type ChaosEffect = "delay" | "fail" | "status" | "offline";

export interface ChaosRule {
  /**
   * Substring or `*` glob matched against the request URL. Deliberately not a
   * regex: these live in YAML written by hand, and an accidental catastrophic
   * pattern would be indistinguishable from the latency it is meant to inject.
   */
  match: string;
  effect: ChaosEffect;
  /** For `delay`, milliseconds to hold the response. */
  delayMs?: number;
  /** For `status`, the HTTP status to return instead of the real response. */
  status?: number;
  /** 0-1. Drawn from a seeded stream, so "0.5" is reproducible, not flaky. */
  probability?: number;
  /** Only affect requests of these methods. Default: all. */
  methods?: string[];
}

export interface ChaosConfig {
  enabled: boolean;
  rules: ChaosRule[];
}

/** What actually happened to one request — recorded so replay can force it. */
export interface ChaosEvent {
  url: string;
  method: string;
  effect: ChaosEffect;
  detail: string;
  /** Ordinal within the run, so replay can match events to requests. */
  seq: number;
}

export const DEFAULT_CHAOS: ChaosConfig = { enabled: false, rules: [] };

/**
 * Substring match, or glob when the pattern contains a star. Unanchored, so
 * both a bare "/api/" and a starred "star-slash-api" style pattern work.
 */
export function matchesPattern(url: string, pattern: string): boolean {
  if (!pattern.includes("*")) return url.includes(pattern);
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(escaped).test(url);
}

export interface ChaosDecision {
  rule: ChaosRule;
  effect: ChaosEffect;
  detail: string;
}

/**
 * Decide what to do with one request.
 *
 * Keyed on `${method} ${url}` plus the request ordinal rather than on a
 * free-running counter, so adding an unrelated request earlier in the run
 * cannot reshuffle the decisions for every request after it. That property is
 * what lets a seed mean the same thing across code changes.
 */
export function decideChaos(
  config: ChaosConfig,
  rng: RngLike,
  request: { url: string; method: string; ordinal: number },
): ChaosDecision | null {
  if (!config.enabled) return null;

  for (const [i, rule] of config.rules.entries()) {
    if (!matchesPattern(request.url, rule.match)) continue;
    if (rule.methods && !rule.methods.map((m) => m.toUpperCase()).includes(request.method.toUpperCase())) {
      continue;
    }

    const probability = rule.probability ?? 1;
    const stream = rng.fork(`chaos:${i}:${request.method}:${request.ordinal}`);
    if (probability < 1 && !stream.chance(probability)) continue;

    return { rule, effect: rule.effect, detail: describeEffect(rule) };
  }
  return null;
}

/**
 * Replay: reproduce a recorded event rather than rolling for it.
 *
 * Matching on the request ordinal is what makes a chaos-caused finding
 * replayable. A recorded event with no matching request simply does not fire —
 * the alternative, applying it to whatever request happens to be in that slot,
 * would inject a delay somewhere it never occurred and call that a reproduction.
 */
export function forcedDecisionFor(
  events: ChaosEvent[],
  ordinal: number,
): ChaosDecision | null {
  const event = events.find((e) => e.seq === ordinal);
  if (!event) return null;
  return {
    rule: reconstructRule(event),
    effect: event.effect,
    detail: event.detail,
  };
}

/** Recover enough of the original rule to re-apply the same effect. */
function reconstructRule(event: ChaosEvent): ChaosRule {
  const delay = /held (\d+)ms/.exec(event.detail);
  const status = /returned (\d+)/.exec(event.detail);
  return {
    match: event.url,
    effect: event.effect,
    ...(delay ? { delayMs: Number(delay[1]) } : {}),
    ...(status ? { status: Number(status[1]) } : {}),
  };
}

export function describeEffect(rule: ChaosRule): string {
  switch (rule.effect) {
    case "delay":
      return `held ${rule.delayMs ?? 2000}ms`;
    case "fail":
      return "connection failed";
    case "status":
      return `returned ${rule.status ?? 500}`;
    case "offline":
      return "offline";
  }
}

/**
 * Human-readable summary for the report.
 *
 * Chaos events must never be presented as application defects — the harness
 * caused them. What matters is what the application did *in response*, which is
 * why these read as conditions rather than findings.
 */
export function summarizeChaos(events: ChaosEvent[]): string {
  if (events.length === 0) return "";
  const byEffect = new Map<ChaosEffect, number>();
  for (const e of events) byEffect.set(e.effect, (byEffect.get(e.effect) ?? 0) + 1);
  return [...byEffect.entries()].map(([effect, n]) => `${n}× ${effect}`).join(", ");
}
