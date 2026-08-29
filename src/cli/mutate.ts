/**
 * `appbacktest mutate` — perturb a path a probe already walked, and see whether
 * the application still holds (spec §9).
 *
 * Execution reuses everything: each mutation is written as a fixture and run
 * through the ordinary runner, so it gets the same checks, evidence, replay
 * viewer and promote/regression path as any other run. A mutation that breaks
 * something is not a special kind of result — it is a normal failing run that
 * can be locked in as a fixture.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import pc from "picocolors";
import { loadContext, runBacktest } from "../index";
import { readRecords } from "./coverage";
import { Rng } from "../core/rng";
import { buildStateGraph } from "../graph";
import { generateMutations, selectMutations, toFixture, type Mutation } from "../mutation";
import type { RunRecord } from "../core/types";

/**
 * Which run is worth perturbing?
 *
 * A run that succeeded is the most valuable source: it establishes that the
 * path works when done tidily, so anything a mutation breaks is genuinely
 * caused by the perturbation rather than by a flow that was already broken.
 * Longer paths beat shorter ones because they offer more places to perturb.
 */
export function pickSourceRun(records: RunRecord[]): RunRecord | undefined {
  const usable = records.filter((r) => !r.replayOf && r.steps.length > 1);
  if (usable.length === 0) return undefined;
  return [...usable].sort((a, b) => {
    const pass = (r: RunRecord) => (r.evaluation.verdict === "PASS" ? 1 : 0);
    return pass(b) - pass(a) || b.steps.length - a.steps.length;
  })[0];
}

export interface MutateOptions {
  configPath: string;
  limit: number;
  seed?: string;
  runId?: string;
}

export async function runMutations(opts: MutateOptions): Promise<number> {
  const ctx = loadContext(opts.configPath);
  const records = readRecords(ctx.outDirAbs);

  const source = opts.runId
    ? records.find((r) => r.runId === opts.runId)
    : pickSourceRun(records);

  if (!source) {
    console.log(
      pc.dim(
        opts.runId
          ? `no run found with id ${opts.runId}`
          : "no recorded run to mutate — npx appbacktest run first",
      ),
    );
    return 0;
  }

  const all = generateMutations(source);
  if (all.length === 0) {
    console.log(
      pc.dim(
        `run ${source.runId} has no steps that can be re-aimed by name, so there is ` +
          "nothing to mutate. Element actions need a recorded target.",
      ),
    );
    return 0;
  }

  const seed = opts.seed ?? source.seed;
  const chosen = selectMutations(all, new Rng(`${seed}:mutate:${source.runId}`), opts.limit);

  console.log(
    `\n${pc.bold("Mutating")} ${pc.dim(`${source.scenarioKey} · ${source.runId} · ${source.evaluation.verdict}`)}`,
  );
  console.log(
    pc.dim(`  ${all.length} possible mutations, running ${chosen.length} (seed ${seed})\n`),
  );

  const before = buildStateGraph(records.filter((r) => !r.replayOf));
  const knownStates = new Set(before.nodes.keys());

  const mutationsDir = join(ctx.outDirAbs, "mutations");
  mkdirSync(mutationsDir, { recursive: true });

  let broke = 0;
  let couldNotRun = 0;
  let skipped = 0;
  const generatedConfigs: string[] = [];

  for (const [i, mutation] of chosen.entries()) {
    const tag = `${mutation.kind}-${mutation.at}`;
    const fixturePath = join(mutationsDir, `${tag}.json`);
    writeFileSync(fixturePath, JSON.stringify(toFixture(mutation), null, 2));

    // The generated config must sit in the SAME directory as the user's, because
    // app.command and every relative path in it resolve against the config's
    // own directory. Writing it under outDir/ made `node server.js` run from
    // .backtests/mutations/, where the server does not exist.
    const configPath = join(ctx.configDir, `.appbacktest-mutation-${tag}.yaml`);
    writeFileSync(configPath, stringify(configForMutation(ctx, source, fixturePath)));
    generatedConfigs.push(configPath);

    process.stdout.write(
      `  ${pc.dim(`${i + 1}/${chosen.length}`)} ${pc.cyan(mutation.kind)} — ${mutation.description}\n`,
    );

    try {
      // print:false — the per-step stream would bury the mutation summary,
      // and each run's evidence is on disk either way.
      const report = await runBacktest({ configPath, seed, print: false });
      const failed = report.totals.failed + report.totals.setupFailed;
      const discrepancy = report.totals.discrepancies > 0;

      const fresh = newStatesFrom(report.runs.map((r) => r.runId), ctx.outDirAbs, knownStates);
      const notes = [
        fresh > 0 ? pc.cyan(`${fresh} new state${fresh === 1 ? "" : "s"}`) : "",
        discrepancy ? pc.red("DISCREPANCY") : "",
      ].filter(Boolean);

      // A probe that gave up could not follow the mutated path at all — the
      // control it needed was gone, because the mutation removed the step that
      // revealed it. The checks then fail for a reason that has nothing to do
      // with the application. Counting that as a breakage would bury the real
      // findings in noise, so it gets its own outcome.
      const unreachable = report.runs.some((r) => r.ending === "gave_up");

      if (unreachable) {
        skipped += 1;
        console.log(
          `      ${pc.dim("– unreachable")} ${pc.dim("the mutated path could not be followed; says nothing about the app")}`,
        );
      } else if (failed > 0) {
        broke += 1;
        console.log(
          `      ${pc.red("✗ broke")}${notes.length ? ` · ${notes.join(" · ")}` : ""}` +
            pc.dim(`  → npx appbacktest promote ${report.runs[0]?.runId ?? ""}`),
        );
      } else {
        console.log(`      ${pc.green("✓ held")}${notes.length ? ` · ${notes.join(" · ")}` : ""}`);
      }
    } catch (err) {
      // One mutation failing to execute must not abandon the rest — but it must
      // never be counted as "held" either. A mutation that did not run is
      // absence of evidence, and reporting it as a pass is the exact failure
      // this tool exists to catch in other people's software.
      couldNotRun += 1;
      console.log(`      ${pc.magenta("· could not run")} ${pc.dim((err as Error).message.slice(0, 120))}`);
    }
  }

  for (const path of generatedConfigs) rmSync(path, { force: true });

  const ran = chosen.length - couldNotRun;
  const meaningful = ran - skipped;
  console.log(`\n${pc.bold("─".repeat(60))}`);
  if (ran === 0) {
    console.log(
      pc.red(`  no mutation actually executed (${couldNotRun} failed to start) — this says ` +
        "nothing about the app"),
    );
  } else {
    console.log(
      `  ${meaningful} of ${ran} mutations were followable · ` +
        (broke > 0 ? pc.red(`${broke} broke the app`) : pc.green("none broke the app")) +
        (skipped > 0 ? pc.dim(`  ·  ${skipped} unreachable`) : "") +
        (couldNotRun > 0 ? pc.magenta(`  ·  ${couldNotRun} could not run`) : ""),
    );
    if (broke > 0) {
      console.log(pc.dim("  Anything that broke is an ordinary failing run: promote it to lock it in."));
    }
  }
  console.log(pc.bold("─".repeat(60)));

  // A tool that could not run anything is a tool failure, not a clean bill of
  // health, so it must not exit 0.
  if (ran === 0) throw new Error("no mutation could be executed — see the errors above");
  return broke;
}

/** Same app, same scenario, same checks — only the decisions change. */
function configForMutation(
  ctx: ReturnType<typeof loadContext>,
  source: RunRecord,
  fixturePath: string,
): Record<string, unknown> {
  const scenario = ctx.config.scenarios[source.scenarioKey];
  if (!scenario) {
    throw new Error(
      `scenario "${source.scenarioKey}" is no longer in the config, so its checks cannot be reused`,
    );
  }
  return {
    app: ctx.config.app,
    provider: { type: "fixture", path: fixturePath },
    personas: ctx.config.personas,
    scenarios: { [source.scenarioKey]: scenario },
    runs: 1,
    browser: { ...ctx.config.browser, watch: false },
    // Absolute, so the mutation's evidence lands beside every other run rather
    // than in a directory relative to the generated config.
    outDir: ctx.outDirAbs,
  };
}

/** How many states this mutation reached that nothing had reached before. */
function newStatesFrom(runIds: string[], outDirAbs: string, known: Set<string>): number {
  const records = readRecords(outDirAbs).filter((r) => runIds.includes(r.runId));
  let fresh = 0;
  for (const record of records) {
    for (const step of record.steps) {
      if (step.state && !known.has(step.state.id)) {
        known.add(step.state.id); // count each new state once across the session
        fresh += 1;
      }
    }
  }
  return fresh;
}
