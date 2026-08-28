/**
 * `appbacktest coverage` — what the population has explored, and what to try next.
 *
 * Pure post-processing over runs already on disk: no browser, no app, no model,
 * no cost. It reads the same records the report does, so it can be run on a
 * colleague's committed artifacts.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pc from "picocolors";
import { loadContext } from "../index";
import { readRunRecord } from "../engine/recorder";
import { buildStateGraph, summarizeCoverage, renderGraph } from "../graph";
import { discoveryCurve, detectSaturation, explorationTargets } from "../graph/coverage";
import type { RunRecord } from "../core/types";

export function readRecords(outDirAbs: string): RunRecord[] {
  const runsDir = join(outDirAbs, "runs");
  if (!existsSync(runsDir)) return [];
  const records: RunRecord[] = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      records.push(readRunRecord(join(runsDir, entry.name)));
    } catch {
      // unreadable or foreign directory — skip
    }
  }
  return records;
}

export function printCoverage(configPath: string, targetLimit = 8): void {
  const { outDirAbs } = loadContext(configPath);
  const records = readRecords(outDirAbs);
  const originals = records.filter((r) => !r.replayOf);

  if (originals.length === 0) {
    console.log(pc.dim("no runs recorded yet — npx appbacktest run"));
    return;
  }

  const graph = buildStateGraph(originals);
  const summary = summarizeCoverage(graph);
  const curve = discoveryCurve(originals);
  const saturation = detectSaturation(curve);

  console.log(`\n${pc.bold("Behavioural coverage")} ${pc.dim(`· ${originals.length} runs`)}`);
  console.log(
    `  ${summary.states} states · ${summary.routes} routes · ${summary.transitions} transitions` +
      (summary.deadEnds ? ` · ${pc.yellow(`${summary.deadEnds} dead-end(s)`)}` : ""),
  );

  console.log(`\n${pc.bold("States")}`);
  console.log(renderGraph(graph));

  // The curve is the honest way to show whether exploration is working: a flat
  // line early means the scenarios never went anywhere, which no single
  // coverage number would reveal.
  console.log(`\n${pc.bold("Discovery")} ${pc.dim("(new states per run)")}`);
  for (const p of curve) {
    const bar = "█".repeat(Math.min(p.newStates, 20));
    const mark = p.newStates > 0 ? pc.green(bar) : pc.dim("·");
    console.log(`  run ${String(p.index).padStart(2)}  ${mark} ${pc.dim(`+${p.newStates} → ${p.totalStates}`)}`);
  }

  const verdict =
    saturation.kind === "saturated"
      ? pc.yellow("SATURATED")
      : saturation.kind === "narrow"
        ? pc.magenta("NARROW")
        : pc.dim(saturation.kind.replace("_", " ").toUpperCase());
  console.log(`\n  ${verdict} ${pc.dim(saturation.reason)}`);

  const targets = explorationTargets(originals, targetLimit);
  if (targets.length === 0) {
    console.log(pc.dim("\nNo unexplored controls — every control seen has been used by some probe."));
    return;
  }

  console.log(`\n${pc.bold("Never tried")} ${pc.dim(`(${graph.unexplored.length} control(s); most-passed-by first)`)}`);
  for (const t of targets) {
    console.log(`  ${pc.cyan(t.control)} ${pc.dim(`on ${t.route} · ${t.priority} probe visit(s)`)}`);
    console.log(pc.dim(`    goal: ${t.goal}`));
  }
  console.log(
    pc.dim(
      "\n  Paste a goal above into a new scenario to send probes at the frontier.\n" +
        "  The goal names the control but does not script the clicks — the probe still\n" +
        "  has to find it, which is where the interesting failures happen.",
    ),
  );
}
