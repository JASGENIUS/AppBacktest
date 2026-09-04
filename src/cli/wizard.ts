/**
 * First-run provider wizard.
 *
 * `init` reads the project rather than asking about it — framework, port and
 * dev command are all already in the repository. The provider is the one thing
 * the repository cannot know, so it is the one thing worth a prompt.
 *
 * Two rules shape this module:
 *
 *   - the key goes to .env or nowhere. appbacktest.yaml gets committed.
 *   - a key is verified before it is written. An unverified key does not fail
 *     at setup, it fails three minutes into a browser run, which is the moment
 *     it costs the most.
 *
 * IO is injected so the flow is testable without a TTY, and so an unscripted
 * question shows up as a test failure rather than a hang.
 */

import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import pc from "picocolors";

export interface WizardIO {
  question(prompt: string): Promise<string>;
  /**
   * Ask for something that must not appear on screen. readline echoes what is
   * typed, so a key asked through `question` lands in scrollback, in a
   * screen-share, and in the screenshot attached to a support issue.
   */
  secret?(prompt: string): Promise<string>;
  write(text: string): void;
}

/** What a verifier is asked to prove reachable. Never logged, never recorded. */
export type VerifyProbe =
  | { type: "anthropic"; model: string; apiKey: string }
  | { type: "openai_compatible"; baseUrl: string; model: string; apiKey?: string };

export type VerifyResult = { ok: true; detail: string } | { ok: false; message: string };

export interface WizardChoice {
  /** The `provider:` block for appbacktest.yaml. Never contains a secret. */
  providerYaml: string;
  /** The line for .env, when a key was supplied here and verified. */
  env?: { key: string; value: string };
  /** One line for the caller to print once setup is done. */
  summary: string;
}

export interface WizardDeps {
  io: WizardIO;
  env: NodeJS.ProcessEnv;
  verify: (probe: VerifyProbe) => Promise<VerifyResult>;
}

const ANTHROPIC_DEFAULT_MODEL = "claude-opus-5";
const ANTHROPIC_KEY_ENV = "ANTHROPIC_API_KEY";
const OPENAI_BASE_URL = "https://api.openai.com/v1";
const OPENAI_KEY_ENV = "OPENAI_API_KEY";

const MENU = `
${pc.bold("Which model should the probes think with?")}

  1) Anthropic (Claude)               best at UI reasoning
  2) OpenAI
  3) Any OpenAI-compatible endpoint   NVIDIA NIM free tier, Ollama, LM Studio
  4) Not now — I'll set it up later
`;

/**
 * The block `init` writes when nobody chose: a real provider, with the
 * alternatives left visible. Also what the wizard returns when the answer is
 * "not now" — deliberately NOT `type: fixture`, which needs a recorded
 * decisions file a first-time user does not have and would fail on run one.
 */
export const DEFAULT_PROVIDER_YAML = `provider:
  type: anthropic          # needs ${ANTHROPIC_KEY_ENV} in .env
  model: ${ANTHROPIC_DEFAULT_MODEL}
  effort: low
  # Any OpenAI-compatible endpoint (NVIDIA NIM free tier, OpenAI, Ollama):
  # type: openai_compatible
  # baseUrl: https://integrate.api.nvidia.com/v1
  # model: nvidia/nemotron-3-super-120b-a12b
  # apiKeyEnv: NVIDIA_API_KEY        # omit for keyless endpoints`;

export async function runProviderWizard(deps: WizardDeps): Promise<WizardChoice> {
  deps.io.write(MENU);
  const choice = await askChoice(deps.io, ["1", "2", "3", "4"]);

  switch (choice) {
    case "1":
      return anthropic(deps);
    case "2":
      return openai(deps);
    case "3":
      return openaiCompatible(deps);
    default:
      return {
        providerYaml: DEFAULT_PROVIDER_YAML,
        summary:
          "Provider left unset — set it up later with a key in .env, or re-run `npx appbacktest init` in a fresh directory.",
      };
  }
}

async function anthropic(deps: WizardDeps): Promise<WizardChoice> {
  const model = (await deps.io.question(`Model [${ANTHROPIC_DEFAULT_MODEL}]: `)).trim() || ANTHROPIC_DEFAULT_MODEL;

  const providerYaml = `provider:
  type: anthropic          # needs ${ANTHROPIC_KEY_ENV} in .env
  model: ${model}
  effort: low              # cost lever: a probe picking its next click is not reasoning-heavy`;

  const key = await resolveKey(deps, ANTHROPIC_KEY_ENV, "Anthropic API key", (apiKey) => ({
    type: "anthropic",
    model,
    apiKey,
  }));

  return { providerYaml, env: key.env, summary: key.summary };
}

async function openai(deps: WizardDeps): Promise<WizardChoice> {
  const baseUrl = (await deps.io.question(`Base URL [${OPENAI_BASE_URL}]: `)).trim() || OPENAI_BASE_URL;
  const model = await askRequired(deps.io, "Model id (from your OpenAI dashboard): ");

  const providerYaml = `provider:
  type: openai             # needs ${OPENAI_KEY_ENV} in .env
  model: ${model}${baseUrl === OPENAI_BASE_URL ? "" : `\n  baseUrl: ${baseUrl}`}`;

  const key = await resolveKey(deps, OPENAI_KEY_ENV, "OpenAI API key", (apiKey) => ({
    type: "openai_compatible",
    baseUrl,
    model,
    apiKey,
  }));

  return { providerYaml, env: key.env, summary: key.summary };
}

async function openaiCompatible(deps: WizardDeps): Promise<WizardChoice> {
  const baseUrl = await askRequired(deps.io, "Base URL (ending in /v1): ");
  const model = await askRequired(deps.io, "Model id: ");
  const resolved = await askEnvVarName(deps.io);
  const keyless = resolved.toLowerCase() === "none";

  if (!keyless) warnIfCleartext(deps.io, baseUrl);

  const providerYaml = `provider:
  type: openai_compatible
  baseUrl: ${baseUrl}
  model: ${model}${keyless ? "" : `\n  apiKeyEnv: ${resolved}`}`;

  if (keyless) {
    // The keyed path below refuses to claim success on a failed check. This
    // one has to do the same: a red ✗ followed by "Keyless endpoint at ..."
    // reads as done, and hands over a config that dies on the first run.
    const result = await deps.verify({ type: "openai_compatible", baseUrl, model });
    reportVerification(deps.io, result);
    return {
      providerYaml,
      summary: result.ok
        ? `Keyless endpoint at ${baseUrl} verified.`
        : `${baseUrl} could not be verified — the config is written, but check the endpoint before your first run.`,
    };
  }

  const key = await resolveKey(deps, resolved, `key for ${baseUrl}`, (apiKey) => ({
    type: "openai_compatible",
    baseUrl,
    model,
    apiKey,
  }));

  return { providerYaml, env: key.env, summary: key.summary };
}

/**
 * Get a working key, or none.
 *
 * Three ways out, and all of them leave a config that runs: the key is already
 * in the environment, a new key verifies, or the person opts out and gets told
 * where to put one later. A key that failed verification is never one of them.
 */
export async function resolveKey(
  deps: WizardDeps,
  keyEnv: string,
  label: string,
  probe: (apiKey: string) => VerifyProbe,
): Promise<{ env?: { key: string; value: string }; summary: string }> {
  if (deps.env[keyEnv]) {
    deps.io.write(pc.dim(`  ${keyEnv} is already set in your environment — using it.`));
    return { summary: `Using the ${keyEnv} already in your environment.` };
  }

  let entered = await askSecret(deps.io, `Paste your ${label} (Enter to skip): `);

  while (entered !== "") {
    const result = await deps.verify(probe(entered));
    reportVerification(deps.io, result);
    if (result.ok) {
      return { env: { key: keyEnv, value: entered }, summary: `${keyEnv} verified and written to .env.` };
    }
    const next = (await deps.io.question("  [r] try another key   [s] skip for now: ")).trim().toLowerCase();
    if (next !== "r") break;
    entered = await askSecret(deps.io, `Paste your ${label} (Enter to skip): `);
  }

  return { summary: `No key set — put ${keyEnv} in .env before your first run.` };
}

function reportVerification(io: WizardIO, result: VerifyResult): void {
  // The detail line is the confirmation. The key itself is never echoed.
  if (result.ok) io.write(pc.green(`  ✓ ${result.detail}`));
  else io.write(pc.red(`  ✗ ${result.message}`));
}

async function askChoice(io: WizardIO, valid: string[]): Promise<string> {
  for (;;) {
    const answer = (await io.question("> ")).trim();
    if (valid.includes(answer)) return answer;
    io.write(pc.yellow(`  Pick one of ${valid.join(", ")}.`));
  }
}

/** Route a secret through the masked channel when the IO offers one. */
async function askSecret(io: WizardIO, prompt: string): Promise<string> {
  return (io.secret ? await io.secret(prompt) : await io.question(prompt)).trim();
}

/**
 * A name that is not a legal shell-style identifier produces a .env line
 * nothing can parse, and the failure surfaces later as "key not set" — which
 * points at the key rather than at the typo that broke the line.
 */
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function askEnvVarName(io: WizardIO): Promise<string> {
  for (;;) {
    const answer = (await io.question(`Env var holding the key, or "none" for a keyless endpoint [${OPENAI_KEY_ENV}]: `)).trim();
    if (answer === "") return OPENAI_KEY_ENV;
    if (answer.toLowerCase() === "none" || ENV_VAR_NAME.test(answer)) return answer;
    io.write(pc.yellow("  A variable name, like NVIDIA_API_KEY — letters, digits and underscores."));
  }
}

/**
 * A bearer token sent to a remote host over plain http is readable by every
 * hop in between. Local endpoints (Ollama, LM Studio) are http by design, and
 * warning about those trains people to ignore the warning that matters.
 */
function warnIfCleartext(io: WizardIO, baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return; // Not parseable; verification will fail with a better message.
  }
  const local = ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"].includes(url.hostname);
  if (url.protocol === "http:" && !local) {
    io.write(pc.yellow(`  ⚠ ${url.host} is plain http — your key would be sent in cleartext. Use https if the endpoint supports it.`));
  }
}

async function askRequired(io: WizardIO, prompt: string): Promise<string> {
  for (;;) {
    const answer = (await io.question(prompt)).trim();
    if (answer !== "") return answer;
    io.write(pc.yellow("  Required."));
  }
}

/**
 * True when there is a human on the other end. `CI` is checked because a CI
 * runner can still allocate a TTY, and a wizard that blocks a pipeline is a
 * worse failure than a wizard that never appears.
 */
export function isInteractive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !env.CI);
}

/** The real terminal IO. Kept out of the flow above so the flow stays testable. */
export function createTerminalIO(): WizardIO & { close(): void } {
  // readline echoes keystrokes to whatever stream it is given, so the mute
  // lives in the stream rather than in readline. The obvious alternative —
  // overriding the private `_writeToOutput` hook — is not present on every
  // interface Node builds, and a mask that silently fails open is worse than
  // no mask at all. Nothing is drawn while muted, not even asterisks, so the
  // key's length does not leak either.
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) process.stdout.write(chunk as Buffer, callback);
      else callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });

  // readline's question() never settles if the interface closes while it is
  // pending — a dropped SSH session or a Ctrl+D leaves the process hung with
  // no output and no exit. Racing the close event turns that into an error.
  let closed = false;
  rl.once("close", () => {
    closed = true;
  });
  const ask = (prompt: string): Promise<string> =>
    Promise.race([
      rl.question(prompt),
      new Promise<never>((_, reject) => {
        if (closed) return reject(new Error("input closed"));
        rl.once("close", () => reject(new Error("input closed")));
      }),
    ]);

  return {
    question: ask,
    secret: async (prompt: string) => {
      // The prompt is written before muting, and asked with an empty one, so
      // the question stays visible while the answer does not.
      process.stdout.write(prompt);
      muted = true;
      try {
        return await ask("");
      } finally {
        muted = false;
        process.stdout.write("\n");
      }
    },
    write: (text: string) => console.log(text),
    close: () => rl.close(),
  };
}
