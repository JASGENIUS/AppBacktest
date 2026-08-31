/**
 * Population reporting (spec §18).
 *
 * One run tells you whether a path works. A population tells you *who* it works
 * for — and the gap between cohorts is usually where the real problem is. An
 * app that 95% of careful readers complete and 40% of skimmers abandon does not
 * have a 70% success rate; it has a reading problem, and the average hides it.
 *
 * Everything here is labelled synthetic, every time it is printed. These are
 * simulated users: the numbers describe this population, and quoting them as a
 * prediction about real users would be the most damaging thing this tool could
 * teach someone to do.
 */

import type { RunRecord } from "../core/types";

export interface CohortStats {
  name: string;
  runs: number;
  completed: number;
  abandoned: number;
  ranOutOfSteps: number;
  failed: number;
  /** completed / runs. */
  completionRate: number;
  avgActions: number;
}

export interface PopulationSummary {
  totalRuns: number;
  completionRate: number;
  abandonedRate: number;
  /** By persona — the cohort the user actually configured. */
  byPersona: CohortStats[];
  /** By behavioural trait band, which cuts across personas. */
  byTrait: CohortStats[];
}

function statsFor(name: string, runs: RunRecord[]): CohortStats {
  const completed = runs.filter((r) => r.evaluation.ending === "done" && r.evaluation.verdict === "PASS").length;
  const abandoned = runs.filter((r) => r.evaluation.ending === "gave_up").length;
  const ranOut = runs.filter((r) => r.evaluation.ending === "max_steps").length;
  const failed = runs.filter((r) => r.evaluation.verdict === "FAIL").length;
  const actions = runs.reduce((n, r) => n + r.steps.length, 0);
  return {
    name,
    runs: runs.length,
    completed,
    abandoned,
    ranOutOfSteps: ranOut,
    failed,
    completionRate: runs.length ? completed / runs.length : 0,
    avgActions: runs.length ? actions / runs.length : 0,
  };
}

/**
 * Trait bands, so cohorts exist even when everyone shares one persona.
 *
 * Reported only when a band actually has runs in it — an empty "skimmers: 0%"
 * row reads as a finding about skimmers rather than the absence of any.
 */
function traitBands(records: RunRecord[]): CohortStats[] {
  const bands: Array<{ name: string; test: (r: RunRecord) => boolean }> = [
    { name: "skims the page", test: (r) => (r.world.persona.readingTendency ?? 1) < 0.5 },
    { name: "reads carefully", test: (r) => (r.world.persona.readingTendency ?? 1) >= 0.5 },
    { name: "impatient", test: (r) => r.world.persona.patience === "low" },
    { name: "patient", test: (r) => r.world.persona.patience === "high" },
    { name: "on mobile", test: (r) => r.world.persona.device === "mobile" },
    { name: "clicks twice", test: (r) => (r.world.persona.doubleClickChance ?? 0) >= 0.3 },
  ];

  const out: CohortStats[] = [];
  for (const band of bands) {
    const runs = records.filter(band.test);
    // A band containing everyone says nothing that the overall number does not.
    if (runs.length === 0 || runs.length === records.length) continue;
    out.push(statsFor(band.name, runs));
  }
  return out.sort((a, b) => a.completionRate - b.completionRate);
}

export function buildPopulation(records: RunRecord[]): PopulationSummary {
  const originals = records.filter((r) => !r.replayOf);

  const byPersonaKey = new Map<string, RunRecord[]>();
  for (const r of originals) {
    if (!byPersonaKey.has(r.personaKey)) byPersonaKey.set(r.personaKey, []);
    byPersonaKey.get(r.personaKey)!.push(r);
  }

  const overall = statsFor("all", originals);
  return {
    totalRuns: originals.length,
    completionRate: overall.completionRate,
    abandonedRate: originals.length ? overall.abandoned / originals.length : 0,
    byPersona: [...byPersonaKey.entries()]
      .map(([key, runs]) => statsFor(key, runs))
      .sort((a, b) => a.completionRate - b.completionRate),
    byTrait: traitBands(originals),
  };
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;

/** Compact terminal rendering. Returns "" when there is nothing worth showing. */
export function renderPopulation(pop: PopulationSummary): string {
  if (pop.totalRuns === 0) return "";

  // With one cohort there is no comparison to make, and the overall numbers
  // are already in the summary line above.
  const cohorts = [...pop.byPersona, ...pop.byTrait];
  if (cohorts.length < 2) return "";

  // The two groupings are the SAME runs counted twice. Printed as one list they
  // appear to sum to more runs than were executed, so they are kept apart and
  // the trait section says outright that it is a re-slice.
  const width = Math.max(...cohorts.map((c) => c.name.length)) + 2;
  const row = (c: CohortStats): string =>
    `    ${c.name.padEnd(width)}${String(c.runs).padEnd(6)}${pct(c.completionRate).padEnd(11)}${c.abandoned}`;
  const header = `  ${" ".repeat(2)}${"".padEnd(width)}runs  completed  abandoned`;

  const lines: string[] = [];
  if (pop.byPersona.length > 0) {
    lines.push("  by persona");
    lines.push(header);
    for (const c of pop.byPersona) lines.push(row(c));
  }
  if (pop.byTrait.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`  by behaviour — the same ${pop.totalRuns} runs, grouped differently`);
    lines.push(header);
    for (const c of pop.byTrait) lines.push(row(c));
  }

  // The gap worth acting on is between cohorts of the SAME grouping. Comparing
  // a persona against a trait band compares two overlapping sets, which can
  // report a gap between a group and part of itself.
  const gapGroup = pop.byPersona.length >= 2 ? pop.byPersona : pop.byTrait;
  if (gapGroup.length >= 2) {
    const best = gapGroup.reduce((a, b) => (a.completionRate >= b.completionRate ? a : b));
    const worst = gapGroup.reduce((a, b) => (a.completionRate <= b.completionRate ? a : b));
    if (best !== worst && best.completionRate - worst.completionRate >= 0.2) {
      lines.push(
        `\n  "${worst.name}" completed ${pct(worst.completionRate)} against "${best.name}" at ${pct(best.completionRate)} —` +
          ` the average hides that gap.`,
      );
    }
  }

  lines.push(`\n  Simulated users, not a prediction about real ones.`);
  return lines.join("\n");
}
