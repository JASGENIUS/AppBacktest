/**
 * Preflight: fail in one actionable line each BEFORE spending time or tokens.
 *
 * The message is for the human. The fields on the error are for the CLI: a
 * missing key and a missing browser are both fixable in situ, and a caller that
 * can tell which one it hit can offer the fix instead of only naming it.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import pc from "picocolors";
import type { AppBacktestConfig } from "../core/types";

export interface PreflightOptions {
  needProvider: boolean;
  /** Overridable so the missing-browser path is testable on a machine that has one. */
  hasBrowser?: () => boolean;
}

/** A preflight failure the caller may be able to resolve rather than just report. */
export class PreflightError extends Error {
  readonly missingKey?: string;
  readonly missingBrowser: boolean;

  constructor(message: string, detail: { missingKey?: string; missingBrowser?: boolean } = {}) {
    super(message);
    this.name = "PreflightError";
    this.missingKey = detail.missingKey;
    this.missingBrowser = detail.missingBrowser ?? false;
  }
}

function chromiumInstalled(): boolean {
  try {
    // executablePath() returns a path even when the browser was never
    // downloaded, so check that it actually exists on disk.
    const exe = chromium.executablePath();
    return Boolean(exe) && existsSync(exe);
  } catch {
    return false;
  }
}

export function preflight(config: AppBacktestConfig, opts: PreflightOptions): void {
  const problems: string[] = [];
  let missingKey: string | undefined;

  // .env is loaded from the working directory, NOT from the config's directory.
  // Naming the exact file removes the guesswork when the two differ.
  const envPath = join(process.cwd(), ".env").replace(/\\/g, "/");

  if (opts.needProvider && config.provider.type === "anthropic" && !process.env.ANTHROPIC_API_KEY) {
    missingKey = "ANTHROPIC_API_KEY";
    problems.push(
      `ANTHROPIC_API_KEY not set — add it to ${envPath}, or use provider.type: fixture for a zero-key run`,
    );
  }
  if (
    opts.needProvider &&
    (config.provider.type === "openai_compatible" || config.provider.type === "openai") &&
    config.provider.apiKeyEnv &&
    !process.env[config.provider.apiKeyEnv]
  ) {
    missingKey = config.provider.apiKeyEnv;
    problems.push(
      `${config.provider.apiKeyEnv} not set — the ${config.provider.type} provider needs it in ${envPath} (or drop apiKeyEnv for keyless endpoints)`,
    );
  }

  const missingBrowser = !(opts.hasBrowser ?? chromiumInstalled)();
  if (missingBrowser) {
    problems.push("Playwright Chromium missing — run: npx playwright install chromium");
  }

  if (problems.length > 0) {
    throw new PreflightError(problems.map((p) => `preflight: ${p}`).join("\n"), { missingKey, missingBrowser });
  }

  // Advisory, not fatal: state checks without a reset break same-seed reproducibility.
  const hasStateCheck = Object.values(config.scenarios).some((s) =>
    s.checks.some((c) => c.type === "http" && (c.count !== undefined || c.equals !== undefined)),
  );
  if (hasStateCheck && !config.app.resetHook) {
    console.log(
      pc.yellow(
        pc.bold(
          "⚠ http count/equals checks configured without app.resetHook — app state lives outside the seed, so " +
            "the same seed will NOT reproduce the same run and count checks will self-poison across runs. " +
            "Add app.resetHook (part of the determinism contract for stateful apps).",
        ),
      ),
    );
  }
}
