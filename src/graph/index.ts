/**
 * Application state graph.
 *
 * Derived from RunRecords rather than built live. That choice matters:
 *
 *   - it is a pure function, so it is testable without a browser
 *   - it runs over runs already on disk, so `report` can rebuild coverage
 *     from a colleague's committed artifacts with no app and no model
 *   - it adds nothing to the hot path, so it cannot perturb a run or change
 *     what replay reproduces
 *
 * Nodes are semantic states (see core/state.ts). Edges are the actions that
 * moved between them. The point of the graph is not visualisation — it is to
 * answer "what has this population not tried yet?", which is what turns
 * exploration from random into guided.
 */

import type { AgentAction, RunRecord, StateSignature, StepRecord } from "../core/types";
import { controlKey, describeState } from "../core/state";

export interface StateNode {
  id: string;
  route: string;
  modal?: string;
  /** Controls observed in this state, deduplicated across every visit. */
  controls: string[];
  /** How many times a probe was in this state when it chose an action. */
  visits: number;
  /** Distinct runs that reached it — a state only one run ever saw is fragile. */
  runIds: string[];
  /** True when a run ended here without completing its goal. */
  terminal: boolean;
}

export interface StateEdge {
  from: string;
  to: string;
  /** Action kind plus the control it targeted: `click:upload pod`. */
  action: string;
  count: number;
  /** How often taking this edge produced an action error. */
  failures: number;
  runIds: string[];
}

export interface StateGraph {
  nodes: Map<string, StateNode>;
  edges: Map<string, StateEdge>;
  /** Controls seen in a state that no run ever activated — the frontier. */
  unexplored: Array<{ stateId: string; route: string; control: string }>;
}

/** Stable label for an edge: what a person would say the probe did. */
export function edgeLabel(action: AgentAction, targetName?: string): string {
  const target = targetName ? `:${targetName.toLowerCase().replace(/\s+/g, " ").slice(0, 40)}` : "";
  switch (action.kind) {
    case "click":
    case "type":
    case "select":
    case "upload":
    case "draw":
    case "drag":
      return `${action.kind}${target}`;
    case "navigate":
      return `navigate:${action.url}`;
    case "press":
      return `press:${action.key}`;
    case "scroll":
      return `scroll:${action.direction}`;
    default:
      return action.kind;
  }
}

function upsertNode(graph: StateGraph, sig: StateSignature, runId: string): StateNode {
  let node = graph.nodes.get(sig.id);
  if (!node) {
    node = {
      id: sig.id,
      route: sig.route,
      ...(sig.modal ? { modal: sig.modal } : {}),
      controls: [],
      visits: 0,
      runIds: [],
      terminal: false,
    };
    graph.nodes.set(sig.id, node);
  }
  // Union the controls: different runs can reach the same state with slightly
  // different affordances (a feature flag, an empty vs populated list).
  for (const c of sig.controls) if (!node.controls.includes(c)) node.controls.push(c);
  if (!node.runIds.includes(runId)) node.runIds.push(runId);
  return node;
}

/**
 * Which control did this action activate? Used to mark a control as explored.
 * Returns the `role|name` key so it lines up with StateSignature.controls.
 */
function activatedControl(step: StepRecord): string | undefined {
  const t = step.target;
  if (!t) return undefined;
  // Must go through the same helper the signature used. Normalizing separately
  // here would mean a probe that clicked a data row never marks `link|*` as
  // explored, and the frontier would claim it untried forever.
  return controlKey(t.role, t.name);
}

/**
 * The state ids and edge keys a single record contributes.
 *
 * Shared with the discovery curve so the two can never disagree about what
 * counts as "new ground", and so the curve can be computed in one pass instead
 * of rebuilding the whole graph once per run.
 */
export function recordFootprint(record: RunRecord): { states: string[]; edges: string[] } {
  if (record.replayOf) return { states: [], edges: [] };
  const steps = record.steps.filter((s) => s.state);
  const states: string[] = [];
  const edges: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const sig = steps[i]!.state!;
    states.push(sig.id);
    const next = steps[i + 1];
    if (!next?.state) continue;
    states.push(next.state.id);
    edges.push(`${sig.id}->${next.state.id}:${edgeLabel(steps[i]!.action, steps[i]!.target?.name)}`);
  }
  return { states, edges };
}

export function buildStateGraph(records: RunRecord[]): StateGraph {
  const graph: StateGraph = { nodes: new Map(), edges: new Map(), unexplored: [] };
  // Controls a run actually activated, keyed by state — the complement of this
  // set within a node's controls is the unexplored frontier.
  const activated = new Map<string, Set<string>>();

  for (const record of records) {
    // Replays are re-executions of a recorded trace; counting them would
    // inflate visit counts and make a state look better explored than it is.
    if (record.replayOf) continue;

    const steps = record.steps.filter((s) => s.state);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const sig = step.state!;
      const node = upsertNode(graph, sig, record.runId);
      node.visits += 1;

      const control = activatedControl(step);
      if (control) {
        if (!activated.has(sig.id)) activated.set(sig.id, new Set());
        activated.get(sig.id)!.add(control);
      }

      const next = steps[i + 1];
      if (!next?.state) {
        // Last recorded state in this run. Terminal only if the run did not
        // finish cleanly — a completed goal is not a dead end.
        if (record.evaluation.ending !== "done") node.terminal = true;
        continue;
      }

      upsertNode(graph, next.state, record.runId);
      const label = edgeLabel(step.action, step.target?.name);
      const key = `${sig.id}->${next.state.id}:${label}`;
      let edge = graph.edges.get(key);
      if (!edge) {
        edge = { from: sig.id, to: next.state.id, action: label, count: 0, failures: 0, runIds: [] };
        graph.edges.set(key, edge);
      }
      edge.count += 1;
      if (!step.result.ok) edge.failures += 1;
      if (!edge.runIds.includes(record.runId)) edge.runIds.push(record.runId);
    }
  }

  for (const node of graph.nodes.values()) {
    const used = activated.get(node.id) ?? new Set<string>();
    for (const control of node.controls) {
      // A password field is not a frontier worth steering toward, and neither
      // is a control nobody could meaningfully "explore" further.
      if (control.startsWith("password|")) continue;
      if (!used.has(control)) {
        graph.unexplored.push({ stateId: node.id, route: node.route, control });
      }
    }
  }

  return graph;
}

export interface CoverageSummary {
  states: number;
  transitions: number;
  /** Distinct routes, ignoring modals — the coarsest useful number. */
  routes: number;
  /** Controls seen but never activated by any probe. */
  unexploredControls: number;
  /** States reached by exactly one run. */
  fragileStates: number;
  /** States where a run stopped without finishing. */
  deadEnds: number;
}

export function summarizeCoverage(graph: StateGraph): CoverageSummary {
  const routes = new Set<string>();
  let fragile = 0;
  let deadEnds = 0;
  for (const n of graph.nodes.values()) {
    routes.add(n.route);
    if (n.runIds.length === 1) fragile += 1;
    if (n.terminal) deadEnds += 1;
  }
  return {
    states: graph.nodes.size,
    transitions: graph.edges.size,
    routes: routes.size,
    unexploredControls: graph.unexplored.length,
    fragileStates: fragile,
    deadEnds,
  };
}

/** Serializable form for the report — Maps do not survive JSON. */
export function graphToJson(graph: StateGraph): {
  nodes: StateNode[];
  edges: StateEdge[];
  unexplored: StateGraph["unexplored"];
  summary: CoverageSummary;
} {
  return {
    nodes: [...graph.nodes.values()].sort((a, b) => b.visits - a.visits),
    edges: [...graph.edges.values()].sort((a, b) => b.count - a.count),
    unexplored: graph.unexplored,
    summary: summarizeCoverage(graph),
  };
}

/** Compact human-readable rendering, for the terminal. */
export function renderGraph(graph: StateGraph, limit = 12): string {
  const lines: string[] = [];
  const nodes = [...graph.nodes.values()].sort((a, b) => b.visits - a.visits).slice(0, limit);
  for (const n of nodes) {
    const flags = [n.terminal ? "dead-end" : "", n.runIds.length === 1 ? "seen once" : ""]
      .filter(Boolean)
      .join(", ");
    lines.push(
      `  ${describeState({ route: n.route, controls: n.controls, id: n.id, ...(n.modal ? { modal: n.modal } : {}) })}` +
        `  ${n.visits} visit${n.visits === 1 ? "" : "s"}${flags ? ` (${flags})` : ""}`,
    );
  }
  if (graph.nodes.size > limit) lines.push(`  … ${graph.nodes.size - limit} more states`);
  return lines.join("\n");
}
