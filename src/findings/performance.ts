/**
 * Performance findings.
 *
 * "The app feels slow" is the most common complaint software gets and the one
 * least often backed by a number. This turns it into evidence: which endpoint,
 * how slow, how often, and which probes had to wait for it.
 *
 * Two rules keep it honest.
 *
 * **Never report our own latency.** Chaos deliberately delays requests, and a
 * finding that says "your API took 2.5 seconds" when the harness held it for
 * 2.5 seconds is the tool blaming the app for its own work. Injected requests
 * are excluded outright.
 *
 * **Never report one slow request as a problem.** A single cold start, a
 * one-off GC pause, a laptop that went to sleep — none of those are the
 * application being slow. A finding needs repetition before it means anything.
 */

import type { Finding, NetworkEntry, ReplayConfig, RunRecord } from "../core/types";

/** Below this, nobody perceives a delay worth reporting. */
const SLOW_MS = 1000;
/** Above this, a person notices and starts wondering whether it worked. */
const VERY_SLOW_MS = 3000;
/** One slow response is an anecdote. */
const MIN_OCCURRENCES = 2;

interface SlowEndpoint {
  key: string;
  method: string;
  path: string;
  durations: number[];
  runIds: Set<string>;
}

/** Group by route shape, so /orders/1 and /orders/2 are one endpoint. */
function endpointKey(entry: NetworkEntry): { key: string; path: string } {
  let path = entry.url;
  try {
    path = new URL(entry.url).pathname;
  } catch {
    // keep the raw string; a non-URL is still groupable
  }
  const normalized = path
    .split("/")
    .map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f-]{16,}$/i.test(seg) ? ":id" : seg))
    .join("/");
  return { key: `${entry.method} ${normalized}`, path: normalized };
}

export function buildPerformanceFindings(args: {
  records: RunRecord[];
  replay: ReplayConfig;
  runDirOf: (record: RunRecord) => string;
}): Finding[] {
  const endpoints = new Map<string, SlowEndpoint>();

  for (const record of args.records) {
    if (record.replayOf) continue;
    for (const step of record.steps) {
      for (const entry of step.incidents.networkDelta ?? []) {
        if (entry.injected) continue; // our latency, not theirs
        const ms = entry.durationMs;
        if (ms === undefined || ms < SLOW_MS) continue;

        const { key, path } = endpointKey(entry);
        let slow = endpoints.get(key);
        if (!slow) {
          slow = { key, method: entry.method, path, durations: [], runIds: new Set() };
          endpoints.set(key, slow);
        }
        slow.durations.push(ms);
        slow.runIds.add(record.runId);
      }
    }
  }

  const findings: Finding[] = [];
  for (const slow of endpoints.values()) {
    if (slow.durations.length < MIN_OCCURRENCES) continue;

    const sorted = [...slow.durations].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const worst = sorted[sorted.length - 1]!;

    // Median, not mean: one 30-second outlier should not turn a healthy
    // endpoint into a finding, and should not inflate one that is real.
    if (median < SLOW_MS) continue;

    const occurrences = args.records
      .filter((r) => slow.runIds.has(r.runId))
      .map((r) => ({
        runId: r.runId,
        runDir: args.runDirOf(r),
        scenarioKey: r.scenarioKey,
        personaKey: r.personaKey,
      }));

    findings.push({
      id: `perf-${hash(slow.key)}`,
      category: "performance",
      severity: median >= VERY_SLOW_MS ? "medium" : "low",
      // Confidence comes from repetition and breadth, never from a model's
      // opinion: the same endpoint being slow across several runs is evidence.
      confidence: Math.min(0.95, 0.5 + slow.durations.length * 0.05 + slow.runIds.size * 0.05),
      title: `${slow.method} ${slow.path} is consistently slow`,
      observed:
        `${slow.method} ${slow.path} took a median of ${Math.round(median)}ms ` +
        `across ${slow.durations.length} calls in ${slow.runIds.size} run(s), ` +
        `worst ${Math.round(worst)}ms.`,
      expected:
        median >= VERY_SLOW_MS
          ? "Above about three seconds a person stops trusting that the action worked, and starts clicking again."
          : "Under a second feels immediate; beyond that people begin to wait consciously.",
      userImpact:
        median >= VERY_SLOW_MS
          ? "Long enough that an impatient user is likely to retry, which is how duplicate submissions happen."
          : "Noticeable, though not yet long enough to change behaviour.",
      reproduction: [`${slow.method} ${slow.path}`],
      evidence: sorted
        .slice(-3)
        .reverse()
        .map((ms) => `${slow.method} ${slow.path} — ${Math.round(ms)}ms`),
      occurrences,
      reproducedIn: `${slow.runIds.size} / ${args.records.filter((r) => !r.replayOf).length} runs`,
      codeRefs: [],
      sourceModified: false,
    });
  }

  return findings.sort((a, b) => b.confidence - a.confidence);
}

/** Short stable id from the endpoint key. */
function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).slice(0, 8);
}
