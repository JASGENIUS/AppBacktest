/**
 * Behavioural coverage: what has this population already explored, what has it
 * not, and is further exploration still paying for itself?
 *
 * The state graph answers "where has anyone been". This module answers the
 * three questions that make the graph useful:
 *
 *   1. discovery curve  — how much NEW ground each successive run found
 *   2. saturation       — whether that curve has flattened (spec §25)
 *   3. frontier targets — what to assign next (spec §8)
 *
 * On (3) there is a design constraint worth stating, because it is easy to
 * violate by accident. Spec §22 requires that simulator knowledge never leak
 * into synthetic user knowledge: a probe must not know something merely
 * because the harness read the source or the coverage map. So coverage does
 * NOT whisper "nobody has clicked this yet" into a running probe's context.
 * It steers one level up, by shaping which *goal* gets assigned — the way a QA
 * lead says "go try the export feature" without explaining why. The probe
 * still discovers the screen on its own terms.
 */

import type { RunRecord } from "../core/types";
import { buildStateGraph, recordFootprint } from "./index";

export interface DiscoveryPoint {
  /** 1-based ordinal of the run within the session. */
  index: number;
  runId: string;
  scenarioKey: string;
  /** States this run reached that no earlier run had. */
  newStates: number;
  /** Transitions this run took that no earlier run had. */
  newTransitions: number;
  /** Cumulative distinct states after this run. */
  totalStates: number;
}

/**
 * Per-run discovery, in the order the runs happened.
 *
 * Computed by replaying the graph build cumulatively rather than by
 * instrumenting the runner, so it stays a pure function over records and works
 * on artifacts already on disk.
 */
export function discoveryCurve(records: RunRecord[]): DiscoveryPoint[] {
  const originals = records.filter((r) => !r.replayOf);
  const ordered = [...originals].sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  // Single pass with running sets. The obvious implementation — rebuild the
  // graph over records 0..i for each i — is quadratic, and a long session is
  // exactly when someone wants this number.
  const seenStates = new Set<string>();
  const seenEdges = new Set<string>();
  const points: DiscoveryPoint[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const record = ordered[i]!;
    const { states, edges } = recordFootprint(record);

    let newStates = 0;
    for (const id of states) {
      if (!seenStates.has(id)) {
        seenStates.add(id);
        newStates += 1;
      }
    }
    let newTransitions = 0;
    for (const key of edges) {
      if (!seenEdges.has(key)) {
        seenEdges.add(key);
        newTransitions += 1;
      }
    }

    points.push({
      index: i + 1,
      runId: record.runId,
      scenarioKey: record.scenarioKey,
      newStates,
      newTransitions,
      totalStates: seenStates.size,
    });
  }
  return points;
}

export type SaturationKind =
  /** Too few runs for a trend to mean anything. */
  | "insufficient_runs"
  /** New ground is still appearing; keep going. */
  | "still_discovering"
  /** Explored meaningfully, and the curve has flattened. More runs will not pay. */
  | "saturated"
  /** Flat, but barely any ground was covered — the scenarios are too narrow. */
  | "narrow";

export interface SaturationVerdict {
  kind: SaturationKind;
  /** True only for `saturated` — "stop, you are done" rather than "stop, this is not working". */
  saturated: boolean;
  /** Plain-English justification, always populated — the number alone is not evidence. */
  reason: string;
  /** New states found across the trailing window. */
  newInWindow: number;
  windowSize: number;
  runsConsidered: number;
  totalStates: number;
}

/** Below this, there is not enough signal to claim anything about a trend. */
const MIN_RUNS_TO_JUDGE = 4;

/**
 * Below this many distinct states, a flat curve says nothing about the
 * application — it says the scenarios never went anywhere. Reporting that as
 * saturation would tell someone they are finished when they have barely begun,
 * which is the more expensive mistake of the two.
 */
const MIN_STATES_FOR_SATURATION = 3;

/**
 * Has exploration stopped finding new ground?
 *
 * Deliberately conservative: it will not call saturation without a trailing
 * window that found nothing AND earlier evidence that this session was capable
 * of finding something. A run of four identical scenarios that never explored
 * anywhere is not "saturated", it is "barely started", and reporting the first
 * as the second would talk someone out of testing further.
 */
export function detectSaturation(curve: DiscoveryPoint[]): SaturationVerdict {
  const runs = curve.length;
  const totalStates = curve.length ? curve[curve.length - 1]!.totalStates : 0;

  if (runs < MIN_RUNS_TO_JUDGE) {
    return {
      kind: "insufficient_runs",
      saturated: false,
      reason: `only ${runs} run${runs === 1 ? "" : "s"} — need at least ${MIN_RUNS_TO_JUDGE} before a trend means anything`,
      newInWindow: curve.reduce((n, p) => n + p.newStates, 0),
      windowSize: runs,
      runsConsidered: runs,
      totalStates,
    };
  }

  const windowSize = Math.max(3, Math.floor(runs / 3));
  const newInWindow = curve.slice(-windowSize).reduce((n, p) => n + p.newStates, 0);
  const base = { newInWindow, windowSize, runsConsidered: runs, totalStates };

  if (newInWindow > 0) {
    return {
      kind: "still_discovering",
      saturated: false,
      reason: `still discovering — ${newInWindow} new state${newInWindow === 1 ? "" : "s"} in the last ${windowSize} runs`,
      ...base,
    };
  }

  if (totalStates < MIN_STATES_FOR_SATURATION) {
    return {
      kind: "narrow",
      saturated: false,
      reason:
        `${runs} runs only ever reached ${totalStates} distinct state${totalStates === 1 ? "" : "s"} — ` +
        `the curve is flat because the scenarios are narrow, not because the app is covered. ` +
        `Broaden the goals rather than adding runs`,
      ...base,
    };
  }

  return {
    kind: "saturated",
    saturated: true,
    reason:
      `the last ${windowSize} runs found no new states, across ${totalStates} discovered ` +
      `in total — more runs of the same scenarios are unlikely to pay`,
    ...base,
  };
}

export interface ExplorationTarget {
  stateId: string;
  route: string;
  /** `role|name` as it appears in StateSignature.controls. */
  control: string;
  /** A goal a probe can be handed, phrased as intent rather than instruction. */
  goal: string;
  /**
   * Higher is more worth exploring. Driven by how many probes stood in this
   * state and declined to touch the control — a control everyone walks past is
   * a better question than one nobody had the chance to reach.
   */
  priority: number;
}

/**
 * Turn the frontier into assignable work.
 *
 * The goal text names the control but frames it as something to accomplish,
 * not a click to perform. That matters: "click the Export button" is a script
 * and reduces the probe to a macro, whereas "find and use Export, then confirm
 * what it did" leaves the probe to locate it, decide what success looks like,
 * and get lost on the way — which is where the interesting failures live.
 */
export function explorationTargets(records: RunRecord[], limit = 10): ExplorationTarget[] {
  const graph = buildStateGraph(records);
  const targets: ExplorationTarget[] = [];

  for (const item of graph.unexplored) {
    const node = graph.nodes.get(item.stateId);
    if (!node) continue;
    const [role, rawName] = item.control.split("|");
    const name = rawName === "*" ? "one of the listed items" : rawName;

    targets.push({
      stateId: item.stateId,
      route: item.route,
      control: item.control,
      goal: goalFor(role ?? "button", name ?? "", item.route),
      priority: node.visits,
    });
  }

  return targets.sort((a, b) => b.priority - a.priority).slice(0, limit);
}

function goalFor(role: string, name: string, route: string): string {
  const where = route === "/" ? "the home page" : `\`${route}\``;
  switch (role) {
    case "link":
      return `Starting from ${where}, follow "${name}" and confirm you end up somewhere sensible.`;
    case "textbox":
    case "select":
      return `On ${where}, fill in "${name}", submit the form, and confirm the value was saved.`;
    case "checkbox":
    case "radio":
      return `On ${where}, change "${name}" and confirm the change actually took effect.`;
    case "file":
      return `On ${where}, attach a file using "${name}" and confirm it was accepted.`;
    default:
      return `On ${where}, find and use "${name}", then confirm what it did.`;
  }
}
