/**
 * Preflight failures, and whether the CLI can do anything about them.
 *
 * Preflight already said the right sentence — "ANTHROPIC_API_KEY not set". The
 * gap it left is that a string is not something a caller can act on, so the
 * most common first-run failure in the tool dead-ends in an error message when
 * the fix is thirty seconds of prompting away. These tests are about the
 * machine-readable half of the failure, not the human-readable half.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config";
import { preflight, PreflightError } from "../src/cli/preflight";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function configWith(providerYaml: string) {
  const dir = mkdtempSync(join(tmpdir(), "abt-preflight-"));
  dirs.push(dir);
  const p = join(dir, "appbacktest.yaml");
  writeFileSync(
    p,
    [
      'app: { name: T, url: "http://localhost:1" }',
      providerYaml,
      "personas:",
      "  p: { patience: low }",
      "scenarios:",
      "  s:",
      "    persona: p",
      '    goal: "do the thing"',
      "    checks: [{ type: text, contains: ok }]",
      "",
    ].join("\n"),
  );
  return loadConfig(p);
}

/**
 * Preflight also checks for a browser. `hasBrowser` is pinned true so a
 * machine that happens to have Chromium installed cannot be the reason
 * nothing threw — otherwise every "no problem here" assertion below passes
 * for a reason that has nothing to do with the key.
 */
function problemFrom(providerYaml: string, env: Record<string, string | undefined> = {}): PreflightError | null {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  try {
    preflight(configWith(providerYaml), { needProvider: true, hasBrowser: () => true });
    return null;
  } catch (err) {
    return err as PreflightError;
  } finally {
    process.env = saved;
  }
}

describe("preflight", () => {
  it("reports a missing anthropic key as something the caller can fix, not just text", () => {
    const err = problemFrom("provider: { type: anthropic }", { ANTHROPIC_API_KEY: undefined });

    expect(err).toBeInstanceOf(PreflightError);
    expect(err?.missingKey).toBe("ANTHROPIC_API_KEY");
  });

  it("still says the actionable sentence a human needs", () => {
    const err = problemFrom("provider: { type: anthropic }", { ANTHROPIC_API_KEY: undefined });

    expect(err?.message).toContain("ANTHROPIC_API_KEY");
    expect(err?.message).toContain(".env");
  });

  it("names whichever variable an openai-compatible endpoint was told to use", () => {
    const err = problemFrom(
      'provider: { type: openai_compatible, baseUrl: "https://api.example.com/v1", model: m, apiKeyEnv: NVIDIA_API_KEY }',
      { NVIDIA_API_KEY: undefined },
    );

    expect(err?.missingKey).toBe("NVIDIA_API_KEY");
  });

  it("passes cleanly when the key is present", () => {
    const err = problemFrom("provider: { type: anthropic }", { ANTHROPIC_API_KEY: "sk-set" });

    // Not `err?.missingKey === undefined`: that is also true when err is null
    // for an unrelated reason, so it would pass with the logic deleted.
    expect(err).toBeNull();
  });

  it("passes cleanly for a keyless endpoint", () => {
    const err = problemFrom('provider: { type: openai_compatible, baseUrl: "http://localhost:11434/v1", model: m }');

    expect(err).toBeNull();
  });

  it("reports a missing browser as fixable too — it is the other half of a fresh install", () => {
    let err: PreflightError | null = null;
    try {
      preflight(configWith("provider: { type: fixture, path: ./f.json }"), {
        needProvider: true,
        hasBrowser: () => false,
      });
    } catch (e) {
      err = e as PreflightError;
    }

    expect(err?.missingBrowser).toBe(true);
    expect(err?.message).toContain("playwright install");
  });

  it("does not ask about a key for a command that needs no provider", () => {
    let err: PreflightError | null = null;
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      preflight(configWith("provider: { type: anthropic }"), { needProvider: false, hasBrowser: () => true });
    } catch (e) {
      err = e as PreflightError;
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }

    expect(err).toBeNull();
  });
});
