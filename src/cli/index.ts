#!/usr/bin/env node
/**
 * appbacktest CLI — a thin, polished shell over the library.
 * Exit codes are CI contracts:
 *   run:        number of FAIL + SETUP_FAILED runs (capped 100)
 *   replay:     0 FIXED · 1 REPRODUCED · 2 DIVERGED · 3 INCONCLUSIVE
 *   regression: REPRODUCED + DIVERGED count (capped 100) — both fail the gate
 */

import "dotenv/config";
import { Command } from "commander";
import pc from "picocolors";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appbacktestVersion,
  loadContext,
  rebuildReport,
  regressionAll,
  replayById,
  runBacktest,
} from "../index";
import { readRunRecord } from "../engine/recorder";
import { printReplayResult } from "../reporting/terminal";
import { printCoverage } from "./coverage";
import { runMutations } from "./mutate";
import { runCompare } from "./compare";
import { initProject, reportEnvWrite } from "./init";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../core/config";
import { verifyProvider } from "../providers/verify";
import { ensureGitignored, upsertEnvKey } from "./envFile";
import { offerPreflightFix } from "./fixups";
import { PreflightError } from "./preflight";
import { createTerminalIO, isInteractive, runProviderWizard, type WizardChoice } from "./wizard";
import { MODES, isTestMode, type TestMode } from "../core/modes";

const program = new Command();
program
  .name("appbacktest")
  .description("Backtesting for applications: AI probes, deterministic verification, replayable failures.")
  .version(appbacktestVersion);

function die(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  console.error(pc.red(`\n${message}`));
  if (process.env.ABT_DEBUG === "1" && err instanceof Error && err.stack) {
    console.error(pc.dim(err.stack));
  }
  process.exit(1);
}

program
  .command("init")
  .description("scaffold appbacktest.yaml, the .backtests/ tree, and the gitignore split")
  .option("-y, --yes", "skip the setup prompts and write the defaults", false)
  .action(async (opts: { yes: boolean }) => {
    try {
      // No TTY means CI, a container, or a pipe. The scaffold is identical
      // there to what it was before the wizard existed — a setup step that
      // behaves differently in CI than on a laptop is worse than none.
      const provider = opts.yes || !isInteractive() ? undefined : await promptForProvider();
      initProject(process.cwd(), { provider });
    } catch (err) {
      die(err);
    }
  });

async function promptForProvider(): Promise<WizardChoice> {
  const io = createTerminalIO();
  try {
    return await runProviderWizard({
      io,
      env: process.env,
      verify: (probe) => verifyProvider(probe),
    });
  } finally {
    io.close();
  }
}

program
  .command("run")
  .description("run the backtest (streams every step; exit code = failed runs)")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .option("--seed <seed>", "world seed (default: random, printed)")
  .option("--scenario <name>", "run a single scenario")
  .option("--headed", "show the browser window", false)
  .option("--watch", "watch the probe: visible browser, slowed down, cursor + HUD", false)
  .option("--mode <mode>", `depth preset: ${MODES.join(" | ")}`)
  .option("--video", "record a video of each run (webm, plus mp4 when ffmpeg is available)", false)
  .action(async (opts: { config: string; seed?: string; scenario?: string; headed: boolean; watch: boolean; mode?: string; video: boolean }) => {
    try {
      if (opts.mode && !isTestMode(opts.mode)) {
        throw new Error(`unknown mode "${opts.mode}" — one of: ${MODES.join(", ")}`);
      }
      const seed = opts.seed ?? String(Math.floor(Math.random() * 900000) + 100000);
      console.log(`${pc.bold("AppBacktest")} ${pc.dim(`v${appbacktestVersion}`)} · seed ${pc.bold(seed)}`);
      if (opts.watch) console.log(pc.dim("watch mode: slowed down so you can follow along\n"));
      const start = () =>
        runBacktest({
          configPath: opts.config,
          seed,
          scenario: opts.scenario,
          headed: opts.headed,
          watch: opts.watch,
          ...(opts.mode ? { mode: opts.mode as TestMode } : {}),
          ...(opts.video ? { video: true } : {}),
        });

      let report;
      try {
        report = await start();
      } catch (err) {
        // A missing key or browser is the most common way a first run fails,
        // and both are fixable from right here. Anything else, or a declined
        // offer, falls through to the original error unchanged.
        if (!(err instanceof PreflightError) || !(await offerFix(err, opts.config))) throw err;
        report = await start();
      }
      process.exit(Math.min(report.totals.failed + report.totals.setupFailed, 100));
    } catch (err) {
      die(err);
    }
  });

/**
 * Install Chromium without a shell and without a PATH lookup.
 *
 * The naive version is `spawnSync("npx", [...], { shell: true })`. On Windows
 * that goes through cmd.exe, which resolves a bare command name from the
 * CURRENT DIRECTORY before PATH — and this tool's current directory is
 * somebody else's repository, by design. A checked-out project containing an
 * `npx.cmd` at its root would get it executed the moment someone said yes to
 * the prompt. Resolving Playwright's own CLI and running it under this Node
 * binary removes the shell, the PATH search and the ambiguity together.
 */
function installChromium(): boolean {
  let cli: string;
  try {
    cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
  } catch {
    console.log(pc.yellow("  Could not locate Playwright's installer — run: npx playwright install chromium"));
    return false;
  }
  return spawnSync(process.execPath, [cli, "install", "chromium"], { stdio: "inherit" }).status === 0;
}

/**
 * Offer to fix a preflight blocker in place. Returns true only when something
 * changed, so a declined offer reports the original failure and nothing else.
 */
async function offerFix(err: PreflightError, configPath: string): Promise<boolean> {
  // Checked before opening the interface, not inside it: attaching readline to
  // a piped stdin in CI consumes input meant for something else.
  if (!isInteractive()) return false;

  const io = createTerminalIO();
  try {
    return await offerPreflightFix(err, loadConfig(configPath).provider, {
      io,
      env: process.env,
      interactive: isInteractive(),
      verify: (probe) => verifyProvider(probe),
      installBrowser: installChromium,
      writeKey: (key, value) => {
        const outcome = upsertEnvKey(process.cwd(), key, value);
        ensureGitignored(process.cwd(), ".env");
        console.log(reportEnvWrite(outcome, key));
      },
    });
  } finally {
    io.close();
  }
}

program
  .command("replay")
  .description("strict replay of a recorded run — deterministic, no LLM, ever")
  .argument("<runId>")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .option("--headed", "show the browser window", false)
  .action(async (runId: string, opts: { config: string; headed: boolean }) => {
    try {
      const record = await replayById({ configPath: opts.config, runId, headed: opts.headed });
      printReplayResult(record);
      const code =
        record.replayOutcome === "FIXED"
          ? 0
          : record.replayOutcome === "REPRODUCED"
            ? 1
            : record.replayOutcome === "DIVERGED"
              ? 2
              : 3;
      process.exit(code);
    } catch (err) {
      die(err);
    }
  });

program
  .command("report")
  .description("regenerate the findings report and replay viewers from recorded runs (no app needed)")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .option("--open", "print the path to open", false)
  .action((opts: { config: string }) => {
    try {
      const path = rebuildReport(opts.config);
      console.log(pc.green(`✓ report written`));
      console.log(`  ${path.replace(/\\/g, "/")}`);
      console.log(pc.dim("  each finding links to a replay you can scrub through"));
    } catch (err) {
      die(err);
    }
  });

program
  .command("promote")
  .description("copy a run (record + evidence) into .backtests/regressions/ — your committed failure library")
  .argument("<runId>")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .action((runId: string, opts: { config: string }) => {
    try {
      const ctx = loadContext(opts.config);
      const src = join(ctx.outDirAbs, "runs", runId);
      if (!existsSync(join(src, "record.json"))) {
        throw new Error(`no run "${runId}" under ${ctx.outDirAbs}/runs — try: npx appbacktest list`);
      }
      const dst = join(ctx.outDirAbs, "regressions", runId);
      if (existsSync(dst)) throw new Error(`fixture "${runId}" already promoted`);
      cpSync(src, dst, { recursive: true });
      console.log(pc.green(`✓ promoted ${runId} → .backtests/regressions/${runId}/`));
      console.log(pc.dim("  commit .backtests/regressions/ to git — it is your team's failure library"));
    } catch (err) {
      die(err);
    }
  });

program
  .command("regression")
  .description("strict-replay every promoted fixture (REPRODUCED and DIVERGED both fail the gate)")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .action(async (opts: { config: string }) => {
    try {
      const results = await regressionAll({ configPath: opts.config });
      if (results.length === 0) {
        console.log(pc.dim("no regression fixtures — promote a failed run first: npx appbacktest promote <runId>"));
        process.exit(0);
      }
      console.log(`\n${pc.bold("Previously discovered failures")}`);
      let gateFails = 0;
      for (const r of results) {
        const mark =
          r.outcome === "FIXED"
            ? pc.green("✓ FIXED     ")
            : r.outcome === "REPRODUCED"
              ? pc.red("✗ REPRODUCED")
              : r.outcome === "DIVERGED"
                ? pc.yellow("~ DIVERGED  ")
                : pc.magenta("? INCONCLUSIVE");
        console.log(`  ${mark} ${r.fixtureId}${r.divergence ? pc.dim(`  (${r.divergence.reason.slice(0, 90)})`) : ""}`);
        if (r.outcome === "REPRODUCED" || r.outcome === "DIVERGED") gateFails += 1;
      }
      if (gateFails > 0) {
        console.log(pc.red(`\ngate not satisfied: ${gateFails} fixture(s) still reproduce or diverged`));
      } else {
        console.log(pc.green("\nall fixtures fixed ✓"));
      }
      process.exit(Math.min(gateFails, 100));
    } catch (err) {
      die(err);
    }
  });

program
  .command("mutate")
  .description("perturb a path a probe already walked and see whether the app still holds")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .option("--limit <n>", "how many mutations to run", "6")
  .option("--seed <seed>", "seed for mutation selection (default: the source run's seed)")
  .option("--run <runId>", "mutate this run instead of the best candidate")
  .action(async (opts: { config: string; limit: string; seed?: string; run?: string }) => {
    try {
      const broke = await runMutations({
        configPath: opts.config,
        limit: Math.max(1, Number(opts.limit) || 6),
        ...(opts.seed ? { seed: opts.seed } : {}),
        ...(opts.run ? { runId: opts.run } : {}),
      });
      // Exit code is the number of mutations that broke something, matching
      // `run`: non-zero means it found something, not that the tool failed.
      process.exit(Math.min(broke, 100));
    } catch (err) {
      console.error(pc.red((err as Error).message));
      process.exit(1);
    }
  });

program
  .command("compare")
  .description("run the same seeded population against two builds and report the difference")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .option("--a <url>", "build A base URL (default: app.url from the config)")
  .requiredOption("--b <url>", "build B base URL")
  .option("--seed <seed>", "shared seed — both sides get the identical population")
  .option("--mode <mode>", `depth preset: ${MODES.join(" | ")}`)
  .action(async (opts: { config: string; a?: string; b: string; seed?: string; mode?: string }) => {
    try {
      if (opts.mode && !isTestMode(opts.mode)) {
        throw new Error(`unknown mode "${opts.mode}" — one of: ${MODES.join(", ")}`);
      }
      const worse = await runCompare({
        configPath: opts.config,
        urlB: opts.b,
        ...(opts.a ? { urlA: opts.a } : {}),
        ...(opts.seed ? { seed: opts.seed } : {}),
        ...(opts.mode ? { mode: opts.mode as TestMode } : {}),
      });
      // Non-zero when B regressed, so this can gate a deploy.
      process.exit(Math.min(worse, 100));
    } catch (err) {
      die(err);
    }
  });

program
  .command("coverage")
  .description("what probes have explored, and which controls nobody has ever tried")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .action((opts: { config: string }) => {
    try {
      printCoverage(opts.config);
    } catch (err) {
      console.error(pc.red((err as Error).message));
      process.exit(1);
    }
  });

program
  .command("list")
  .description("list recorded runs and promoted fixtures")
  .option("--config <path>", "config file", "appbacktest.yaml")
  .action((opts: { config: string }) => {
    try {
      const ctx = loadContext(opts.config);
      for (const [label, dir] of [
        ["runs", join(ctx.outDirAbs, "runs")],
        ["regressions", join(ctx.outDirAbs, "regressions")],
      ] as const) {
        console.log(pc.bold(`\n${label}:`));
        if (!existsSync(dir)) {
          console.log(pc.dim("  (none)"));
          continue;
        }
        const ids = readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
        if (ids.length === 0) console.log(pc.dim("  (none)"));
        for (const id of ids) {
          try {
            const rec = readRunRecord(join(dir, id));
            const v = rec.evaluation.verdict;
            const mark =
              rec.replayOutcome ??
              (v === "PASS" ? pc.green("PASS") : v === "FAIL" ? pc.red("FAIL") : pc.magenta(v));
            console.log(
              `  ${id}  ${mark}${rec.evaluation.discrepancy ? pc.red("  DISCREPANCY") : ""}  ${pc.dim(rec.startedAt)}`,
            );
          } catch {
            console.log(`  ${id}  ${pc.dim("(unreadable record)")}`);
          }
        }
      }
    } catch (err) {
      die(err);
    }
  });

program.parseAsync(process.argv).catch(die);
