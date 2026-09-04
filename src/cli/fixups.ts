/**
 * Turning a preflight failure into an offer.
 *
 * `run` used to end here with a correct sentence and nothing else. Both of the
 * blockers a fresh install hits — no API key, no browser — are thirty seconds
 * of work that the process is already standing in the right place to do.
 *
 * The offer is only ever made to a human. In CI this module does nothing at
 * all, because a prompt nobody answers is a hung pipeline, which is a worse
 * failure than the one it was trying to fix.
 */

import pc from "picocolors";
import type { ProviderConfig } from "../core/types";
import type { PreflightError } from "./preflight";
import { resolveKey, type VerifyProbe, type VerifyResult, type WizardIO } from "./wizard";

export interface FixupDeps {
  io: WizardIO;
  /** Mutated on success: .env was read at startup, so the retry reads this. */
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  verify: (probe: VerifyProbe) => Promise<VerifyResult>;
  installBrowser: () => boolean;
  writeKey: (key: string, value: string) => void;
}

/**
 * Offer to fix what preflight found. Returns true only when something actually
 * changed — the caller retries on true, and reports the original failure
 * otherwise, so a declined offer is indistinguishable from no offer at all.
 */
export async function offerPreflightFix(
  err: PreflightError,
  provider: ProviderConfig,
  deps: FixupDeps,
): Promise<boolean> {
  if (!deps.interactive) return false;

  let fixed = false;

  // Browser first: it is the slower fix, and a key prompt in front of a
  // download is a person watching a progress bar they could have started.
  if (err.missingBrowser) {
    deps.io.write(pc.yellow("\nPlaywright's Chromium is not installed — probes need a real browser."));
    if (await confirm(deps.io, "Install it now? [Y/n] ")) {
      fixed = deps.installBrowser() || fixed;
    }
  }

  if (err.missingKey) {
    const probe = probeFactory(provider, err.missingKey);
    if (!probe) {
      // Preflight named a key this provider has no way to verify. Saying so
      // beats returning silently as if there had been nothing to offer.
      deps.io.write(pc.yellow(`\n${err.missingKey} is not set, and the configured provider cannot verify it here.`));
    } else {
      deps.io.write(pc.yellow(`\n${err.missingKey} is not set — probes need a model to think with.`));
      if (await confirm(deps.io, "Set it now? [Y/n] ")) {
        const result = await resolveKey(deps, err.missingKey, err.missingKey, probe);
        if (result.env) {
          deps.writeKey(result.env.key, result.env.value);
          // The process already read .env at startup; without this the retry
          // fails in exactly the same place for exactly the same reason.
          deps.env[result.env.key] = result.env.value;
          fixed = true;
        }
      }
    }
  }

  return fixed;
}

/**
 * Build the probe for the provider the config already chose. Verification has
 * to ask the same endpoint the run will ask — a key that works against the
 * public API and not against the configured gateway is still a broken run.
 */
function probeFactory(
  provider: ProviderConfig,
  keyEnv: string,
): ((apiKey: string) => VerifyProbe) | null {
  switch (provider.type) {
    case "anthropic":
      return (apiKey) => ({ type: "anthropic", model: provider.model ?? "claude-opus-5", apiKey });
    case "openai":
    case "openai_compatible":
      if (provider.apiKeyEnv !== keyEnv) return null;
      return (apiKey) => ({
        type: "openai_compatible",
        baseUrl: provider.baseUrl,
        model: provider.model,
        apiKey,
      });
    case "fixture":
      // The fixture provider needs no key, so there is nothing here to offer.
      return null;
  }
}

async function confirm(io: WizardIO, prompt: string): Promise<boolean> {
  const answer = (await io.question(prompt)).trim().toLowerCase();
  return answer === "" || answer === "y" || answer === "yes";
}
