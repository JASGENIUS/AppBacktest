/**
 * The first-run provider wizard.
 *
 * The thing worth testing is not "does it print a menu" — it is that the
 * wizard cannot produce a config that fails on the first run. Three failure
 * modes are asserted harder than the happy path:
 *
 *   1. a secret must never reach appbacktest.yaml (that file gets committed)
 *   2. an unverified key must never be written (a typo costs a whole run)
 *   3. answering nothing must still leave a usable config
 *
 * The IO is scripted rather than a real TTY, and an unscripted question is a
 * test failure — that is what stops the wizard from quietly growing prompts.
 */
import { describe, expect, it } from "vitest";
import { createTerminalIO, runProviderWizard, type VerifyProbe, type VerifyResult } from "../src/cli/wizard";

function scripted(answers: string[]) {
  const asked: string[] = [];
  const written: string[] = [];
  const remaining = [...answers];
  return {
    asked,
    written,
    text: () => written.join("\n"),
    io: {
      async question(prompt: string): Promise<string> {
        asked.push(prompt);
        const next = remaining.shift();
        if (next === undefined) throw new Error(`wizard asked an unscripted question: ${prompt}`);
        return next;
      },
      write(text: string): void {
        written.push(text);
      },
    },
  };
}

/** Records what was verified so a test can assert the key never left the wizard. */
function recordingVerifier(results: VerifyResult[]) {
  const probes: VerifyProbe[] = [];
  const queue = [...results];
  return {
    probes,
    verify: async (probe: VerifyProbe): Promise<VerifyResult> => {
      probes.push(probe);
      return queue.shift() ?? { ok: true, detail: "ok" };
    },
  };
}

const OK = { ok: true as const, detail: "claude-opus-5 responded in 840ms" };

describe("runProviderWizard", () => {
  it("writes the chosen provider to yaml and the key to the environment, separately", async () => {
    const s = scripted(["1", "", "sk-ant-secret"]);
    const v = recordingVerifier([OK]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.providerYaml).toContain("type: anthropic");
    expect(choice.providerYaml).toContain("model: claude-opus-5");
    expect(choice.env).toEqual({ key: "ANTHROPIC_API_KEY", value: "sk-ant-secret" });
  });

  it("never puts the api key in the yaml block", async () => {
    const s = scripted(["1", "", "sk-ant-secret"]);
    const v = recordingVerifier([OK]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // appbacktest.yaml is a committed file. The key belongs in .env or nowhere.
    expect(choice.providerYaml).not.toContain("sk-ant-secret");
  });

  it("never echoes the api key back to the terminal", async () => {
    const s = scripted(["1", "", "sk-ant-secret"]);
    const v = recordingVerifier([OK]);

    await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // Terminals scroll back, get screenshotted, and get pasted into issues.
    expect(s.text()).not.toContain("sk-ant-secret");
  });

  it("verifies the key before returning it", async () => {
    const s = scripted(["1", "", "sk-ant-secret"]);
    const v = recordingVerifier([OK]);

    await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(v.probes).toEqual([
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant-secret" },
    ]);
  });

  it("discards a key that failed verification and keeps the one that passed", async () => {
    const s = scripted(["1", "", "sk-typo", "r", "sk-good"]);
    const v = recordingVerifier([{ ok: false, message: "401 invalid x-api-key" }, OK]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.env).toEqual({ key: "ANTHROPIC_API_KEY", value: "sk-good" });
    expect(s.text()).toContain("401 invalid x-api-key");
  });

  it("returns no key at all when verification fails and the user gives up", async () => {
    const s = scripted(["1", "", "sk-typo", "s"]);
    const v = recordingVerifier([{ ok: false, message: "401 invalid x-api-key" }]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // A key that does not work is worse than no key: it fails three minutes in.
    expect(choice.env).toBeUndefined();
    expect(choice.providerYaml).toContain("type: anthropic");
  });

  it("treats an empty key as 'later' without calling the verifier", async () => {
    const s = scripted(["1", "", ""]);
    const v = recordingVerifier([]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.env).toBeUndefined();
    expect(v.probes).toEqual([]);
    expect(choice.providerYaml).toContain("type: anthropic");
  });

  it("does not ask for a key that is already in the environment", async () => {
    const s = scripted(["1", ""]);
    const v = recordingVerifier([]);

    const choice = await runProviderWizard({
      io: s.io,
      env: { ANTHROPIC_API_KEY: "sk-already-here" },
      verify: v.verify,
    });

    expect(choice.env).toBeUndefined();
    expect(s.text()).toContain("ANTHROPIC_API_KEY");
  });

  it("re-asks instead of crashing when the menu answer is not an option", async () => {
    const s = scripted(["banana", "9", "4"]);
    const v = recordingVerifier([]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.providerYaml).toContain("type: anthropic");
    expect(choice.env).toBeUndefined();
  });

  it("leaves a runnable config when the user skips setup entirely", async () => {
    const s = scripted(["4"]);
    const v = recordingVerifier([]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // Skipping must not produce `type: fixture` — the fixture provider needs a
    // recorded decisions file that a first-time user does not have, so that
    // config would fail on the very first run.
    expect(choice.providerYaml).not.toContain("type: fixture");
    expect(choice.env).toBeUndefined();
    expect(choice.summary.toLowerCase()).toContain("later");
  });

  it("asks an openai-compatible endpoint for its url, model and key variable", async () => {
    const s = scripted(["3", "https://integrate.api.nvidia.com/v1", "nvidia/nemotron-3", "NVIDIA_API_KEY", "nv-key"]);
    const v = recordingVerifier([{ ok: true, detail: "responded in 1.2s" }]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.providerYaml).toContain("type: openai_compatible");
    expect(choice.providerYaml).toContain("baseUrl: https://integrate.api.nvidia.com/v1");
    expect(choice.providerYaml).toContain("model: nvidia/nemotron-3");
    expect(choice.providerYaml).toContain("apiKeyEnv: NVIDIA_API_KEY");
    expect(choice.env).toEqual({ key: "NVIDIA_API_KEY", value: "nv-key" });
  });

  it("omits apiKeyEnv entirely for a keyless endpoint", async () => {
    const s = scripted(["3", "http://localhost:11434/v1", "llama3.1", "none"]);
    const v = recordingVerifier([{ ok: true, detail: "responded in 300ms" }]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // apiKeyEnv present-but-unset is a preflight failure; omitted is the
    // supported way to say "this endpoint wants no bearer token".
    expect(choice.providerYaml).not.toContain("apiKeyEnv");
    expect(choice.env).toBeUndefined();
    expect(v.probes[0]).toEqual({
      type: "openai_compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.1",
    });
  });

  it("asks for the key through the masked channel, not the echoing one", async () => {
    const s = scripted(["1", ""]);
    const v = recordingVerifier([OK]);
    const secrets: string[] = [];

    const choice = await runProviderWizard({
      io: {
        ...s.io,
        secret: async (prompt: string) => {
          secrets.push(prompt);
          return "sk-ant-secret";
        },
      },
      env: {},
      verify: v.verify,
    });

    // readline echoes what is typed. A key must not go through io.question.
    expect(secrets).toHaveLength(1);
    expect(choice.env?.value).toBe("sk-ant-secret");
    expect(s.asked).not.toContain("Paste your Anthropic API key (Enter to skip): ");
  });

  it("warns before sending a key over cleartext http to a remote host", async () => {
    const s = scripted(["3", "http://gateway.example.com/v1", "m", "MY_KEY", "k"]);
    const v = recordingVerifier([OK]);

    await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(s.text().toLowerCase()).toContain("cleartext");
  });

  it("does not warn about http for a local endpoint, where it is normal", async () => {
    const s = scripted(["3", "http://localhost:11434/v1", "llama3.1", "none"]);
    const v = recordingVerifier([OK]);

    await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // Ollama and LM Studio are http on localhost. Warning here trains people
    // to ignore the warning that matters.
    expect(s.text().toLowerCase()).not.toContain("cleartext");
  });

  it("re-asks for an env var name that would produce a broken .env line", async () => {
    const s = scripted(["3", "https://api.example.com/v1", "m", "MY KEY=x", "MY_KEY", "k"]);
    const v = recordingVerifier([OK]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.providerYaml).toContain("apiKeyEnv: MY_KEY");
    expect(choice.env?.key).toBe("MY_KEY");
  });

  it("does not call a failed keyless endpoint set up", async () => {
    const s = scripted(["3", "http://localhost:11434/v1", "llama3.1", "none"]);
    const v = recordingVerifier([{ ok: false, message: "connect ECONNREFUSED 127.0.0.1:11434" }]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    // The keyed path reports a failed check honestly. A keyless one that says
    // "Keyless endpoint at ..." after a red ✗ hands the user a config that
    // fails three minutes into a run — the exact failure verification exists
    // to move forward in time.
    expect(choice.summary.toLowerCase()).not.toContain("keyless endpoint at");
    expect(choice.summary.toLowerCase()).toMatch(/not verified|could not/);
  });

  it("rejects a pending prompt when stdin goes away instead of hanging forever", async () => {
    const io = createTerminalIO();
    const pending = io.question("are you there? ");

    io.close();

    // readline's question() never settles when the interface closes. On a
    // dropped SSH session that is a process hung with no output and no way out.
    await expect(pending).rejects.toThrow(/input closed/i);
  });

  it("builds a terminal IO that can actually mask input on this Node version", () => {
    // Masking overrides readline's private _writeToOutput. If a Node release
    // renames or drops it, the failure is a crash at construction — before the
    // menu is drawn — so this is worth pinning rather than discovering live.
    const io = createTerminalIO();
    try {
      expect(typeof io.secret).toBe("function");
    } finally {
      io.close();
    }
  });

  it("uses openai defaults for url and key variable but insists on a model", async () => {
    const s = scripted(["2", "", "gpt-nonexistent-1", "sk-openai"]);
    const v = recordingVerifier([{ ok: true, detail: "responded in 900ms" }]);

    const choice = await runProviderWizard({ io: s.io, env: {}, verify: v.verify });

    expect(choice.providerYaml).toContain("type: openai");
    expect(choice.providerYaml).toContain("model: gpt-nonexistent-1");
    expect(choice.env).toEqual({ key: "OPENAI_API_KEY", value: "sk-openai" });
  });
});
