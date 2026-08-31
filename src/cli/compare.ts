/**
 * `appbacktest compare` — did this change make the application better or worse?
 *
 * Runs the same scenarios, the same personas and the same seed against two
 * builds, then reports the difference. Using one seed for both sides is the
 * whole point: without it you are comparing two different populations doing two
 * different things, and any difference you see might be either.
 *
 * What this is not: an A/B test. These are simulated users, so the numbers say
 * "build B was better for this population of probes under these conditions",
 * never "build B will convert better". The report says so out loud, because a
 * synthetic number quoted as a real one is worse than no number.
 */

import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import pc from "picocolors";
import { loadContext, runBacktest } from "../index";
import type { BacktestReport } from "../core/types";
import type { TestMode } from "../core/modes";

export interface CompareOptions {
  configPath: string;
  /** Base URL of build A. Defaults to the config's app.url. */
  urlA?: string;
  urlB: string;
  seed?: string;
  mode?: TestMode;
}

export interface SideResult {
  label: string;
  url: string;
  report: BacktestReport;
}

/** One comparable number, and which direction is good. */
interface Metric {
  label: string;
  a: number;
  b: number;
  /** true when a lower number is the better outcome. */
  lowerIsBetter: boolean;
  format?: (n: number) => string;
}

export async function runCompare(opts: CompareOptions): Promise<number> {
  const ctx = loadContext(opts.configPath);
  const urlA = opts.urlA ?? ctx.config.app.url;
  const seed = opts.seed ?? String(Math.floor(Math.random() * 900000) + 100000);

  console.log(`\n${pc.bold("Comparing two builds")} ${pc.dim(`seed ${seed} — identical population on both sides`)}`);
  console.log(pc.dim(`  A: ${urlA}`));
  console.log(pc.dim(`  B: ${opts.urlB}\n`));

  const a = await runSide("A", urlA, ctx, opts, seed);
  const b = await runSide("B", opts.urlB, ctx, opts, seed);

  printComparison(a, b);
  // Exit non-zero when B is worse, so this can gate a deploy.
  return regressionCount(a.report, b.report);
}

async function runSide(
  label: string,
  url: string,
  ctx: ReturnType<typeof loadContext>,
  opts: CompareOptions,
  seed: string,
): Promise<SideResult> {
  // Each side gets its own artifact directory. Sharing one would let A's runs
  // contaminate B's coverage and findings, and the whole comparison with it.
  const outDir = join(ctx.outDirAbs, "compare", label);
  mkdirSync(outDir, { recursive: true });

  const configPath = join(ctx.configDir, `.appbacktest-compare-${label}.yaml`);
  writeFileSync(
    configPath,
    stringify({
      app: {
        ...ctx.config.app,
        url,
        // The build is already running at `url`; starting another copy would
        // either fail on a taken port or test the wrong process.
        ...(ctx.config.app.command ? { command: undefined } : {}),
      },
      provider: ctx.config.provider,
      personas: ctx.config.personas,
      scenarios: ctx.config.scenarios,
      runs: ctx.config.runs,
      browser: { ...ctx.config.browser, watch: false },
      chaos: ctx.config.chaos,
      outDir,
    }),
  );

  process.stdout.write(pc.dim(`  running build ${label}…`));
  try {
    const report = await runBacktest({
      configPath,
      seed,
      print: false,
      ...(opts.mode ? { mode: opts.mode } : {}),
    });
    console.log(pc.dim(` ${report.totals.total} runs`));
    return { label, url, report };
  } finally {
    rmSync(configPath, { force: true });
  }
}

function metricsOf(a: BacktestReport, b: BacktestReport): Metric[] {
  const rate = (r: BacktestReport) => (r.totals.total ? r.totals.passed / r.totals.total : 0);
  const avgActions = (r: BacktestReport) =>
    r.totals.total ? r.totals.actions / r.totals.total : 0;
  const defects = (r: BacktestReport) =>
    r.findingCounts.critical_failure + r.findingCounts.functional_bug;

  return [
    { label: "goal completion", a: rate(a), b: rate(b), lowerIsBetter: false, format: pct },
    { label: "failed runs", a: a.totals.failed, b: b.totals.failed, lowerIsBetter: true },
    { label: "discrepancies", a: a.totals.discrepancies, b: b.totals.discrepancies, lowerIsBetter: true },
    { label: "defects found", a: defects(a), b: defects(b), lowerIsBetter: true },
    { label: "usability issues", a: a.findingCounts.usability, b: b.findingCounts.usability, lowerIsBetter: true },
    { label: "visual defects", a: a.findingCounts.visual_bug, b: b.findingCounts.visual_bug, lowerIsBetter: true },
    { label: "actions per run", a: avgActions(a), b: avgActions(b), lowerIsBetter: true, format: (n) => n.toFixed(1) },
    {
      label: "states reached",
      a: a.totals.coverage?.states ?? 0,
      b: b.totals.coverage?.states ?? 0,
      lowerIsBetter: false,
    },
  ];
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;

function printComparison(a: SideResult, b: SideResult): void {
  const metrics = metricsOf(a.report, b.report);
  const width = Math.max(...metrics.map((m) => m.label.length)) + 2;

  console.log(`\n${pc.bold("".padEnd(width))}${"BUILD A".padEnd(12)}BUILD B`);
  let better = 0;
  let worse = 0;

  for (const m of metrics) {
    const fmt = m.format ?? ((n: number) => String(Math.round(n)));
    const delta = m.b - m.a;
    const improved = m.lowerIsBetter ? delta < 0 : delta > 0;
    const regressed = m.lowerIsBetter ? delta > 0 : delta < 0;
    if (improved) better += 1;
    if (regressed) worse += 1;

    const arrow = delta === 0 ? pc.dim("  =") : improved ? pc.green(" ▲") : pc.red(" ▼");
    console.log(
      `${m.label.padEnd(width)}${fmt(m.a).padEnd(12)}${fmt(m.b).padEnd(8)}${arrow}`,
    );
  }

  console.log("");
  if (worse === 0 && better > 0) {
    console.log(pc.green(`  Build B is better on ${better} of ${metrics.length} measures, worse on none.`));
  } else if (better === 0 && worse > 0) {
    console.log(pc.red(`  Build B is worse on ${worse} of ${metrics.length} measures.`));
  } else if (better === 0 && worse === 0) {
    console.log(pc.dim("  No measurable difference between the two builds."));
  } else {
    console.log(
      pc.yellow(`  Mixed: build B is better on ${better} measure(s) and worse on ${worse}.`),
    );
  }

  // Said every time, deliberately. A synthetic number quoted as a real one is
  // worse than no number at all.
  console.log(
    pc.dim(
      "\n  These are simulated users under identical seeded conditions. The numbers\n" +
        "  describe how this population fared on each build — not how real people will.",
    ),
  );
}

function regressionCount(a: BacktestReport, b: BacktestReport): number {
  return metricsOf(a, b).filter((m) => (m.lowerIsBetter ? m.b > m.a : m.b < m.a)).length;
}
