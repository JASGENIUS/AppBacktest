/**
 * What `run` does when preflight fails at something it could fix.
 *
 * This is the most-hit path in the whole tool: install it, run it, discover
 * there is no key. Today that is a dead end with a correct sentence in it. The
 * rules here are the ones that keep an offer from becoming an ambush — never
 * prompt where nobody is watching, never retry unless something actually
 * changed, and never write a key that did not verify.
 */
import { describe, expect, it } from "vitest";
import { offerPreflightFix } from "../src/cli/fixups";
import { PreflightError } from "../src/cli/preflight";
import type { ProviderConfig } from "../src/core/types";

const ANTHROPIC: ProviderConfig = { type: "anthropic", model: "claude-opus-5" };

function harness(answers: string[], opts: { verifyOk?: boolean; installOk?: boolean } = {}) {
  const remaining = [...answers];
  const asked: string[] = [];
  const written: string[] = [];
  const keysWritten: Array<{ key: string; value: string }> = [];
  let installs = 0;
  const env: NodeJS.ProcessEnv = {};
  return {
    asked,
    keysWritten,
    env,
    installs: () => installs,
    text: () => written.join("\n"),
    deps: {
      io: {
        async question(prompt: string) {
          asked.push(prompt);
          const next = remaining.shift();
          if (next === undefined) throw new Error(`unscripted question: ${prompt}`);
          return next;
        },
        write: (t: string) => written.push(t),
      },
      env,
      verify: async () =>
        opts.verifyOk === false
          ? ({ ok: false, message: "401 invalid x-api-key" } as const)
          : ({ ok: true, detail: "responded in 700ms" } as const),
      installBrowser: () => {
        installs += 1;
        return opts.installOk !== false;
      },
      writeKey: (key: string, value: string) => {
        keysWritten.push({ key, value });
      },
    },
  };
}

describe("offerPreflightFix", () => {
  it("asks nothing and fixes nothing when nobody is watching", async () => {
    const h = harness([]);
    const err = new PreflightError("preflight: ANTHROPIC_API_KEY not set", { missingKey: "ANTHROPIC_API_KEY" });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: false });

    // A prompt in CI is a hung pipeline, which is worse than a clear failure.
    expect(fixed).toBe(false);
    expect(h.asked).toEqual([]);
  });

  it("takes a key, verifies it, writes it, and says a retry is worth it", async () => {
    const h = harness(["y", "sk-ant-good"]);
    const err = new PreflightError("preflight: ANTHROPIC_API_KEY not set", { missingKey: "ANTHROPIC_API_KEY" });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(true);
    expect(h.keysWritten).toEqual([{ key: "ANTHROPIC_API_KEY", value: "sk-ant-good" }]);
  });

  it("puts the key into the live environment so the retry can see it", async () => {
    const h = harness(["y", "sk-ant-good"]);
    const err = new PreflightError("x", { missingKey: "ANTHROPIC_API_KEY" });

    await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    // .env is read at process start. Without this the retry fails identically.
    expect(h.env.ANTHROPIC_API_KEY).toBe("sk-ant-good");
  });

  it("writes nothing when the key does not verify", async () => {
    const h = harness(["y", "sk-typo", "s"], { verifyOk: false });
    const err = new PreflightError("x", { missingKey: "ANTHROPIC_API_KEY" });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(false);
    expect(h.keysWritten).toEqual([]);
    expect(h.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("leaves the original failure alone when the offer is declined", async () => {
    const h = harness(["n"]);
    const err = new PreflightError("x", { missingKey: "ANTHROPIC_API_KEY" });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(false);
    expect(h.keysWritten).toEqual([]);
  });

  it("offers to install the missing browser", async () => {
    const h = harness(["y"]);
    const err = new PreflightError("x", { missingBrowser: true });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(h.installs()).toBe(1);
    expect(fixed).toBe(true);
  });

  it("does not claim a fix when the install failed", async () => {
    const h = harness(["y"], { installOk: false });
    const err = new PreflightError("x", { missingBrowser: true });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(false);
  });

  it("fixes both blockers in one pass rather than one failed run each", async () => {
    const h = harness(["y", "y", "sk-ant-good"]);
    const err = new PreflightError("x", { missingKey: "ANTHROPIC_API_KEY", missingBrowser: true });

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(true);
    expect(h.installs()).toBe(1);
    expect(h.keysWritten).toHaveLength(1);
  });

  it("has nothing to offer for a failure it cannot fix", async () => {
    const h = harness([]);
    const err = new PreflightError("preflight: something else entirely");

    const fixed = await offerPreflightFix(err, ANTHROPIC, { ...h.deps, interactive: true });

    expect(fixed).toBe(false);
    expect(h.asked).toEqual([]);
  });
});
