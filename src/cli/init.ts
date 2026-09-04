/**
 * `appbacktest init` — scaffold config + artifact tree + the exact gitignore
 * split (.backtests/runs ignored; .backtests/regressions committed — that
 * split is what makes the team failure-library real).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pc from "picocolors";
import { detectProject, suggestScenarios, type DetectedProject } from "./detect";
import { ensureGitignored, upsertEnvKey, type UpsertOutcome } from "./envFile";
import { DEFAULT_PROVIDER_YAML, type WizardChoice } from "./wizard";

const templateConfig = (providerYaml: string) => `# AppBacktest configuration — https://github.com/JASGENIUS/AppBacktest
# Probes (AI-simulated users) pursue goals through your real UI; deterministic checks
# verify what actually happened; failures become replayable regressions.

app:
  name: My App
  url: http://localhost:3000
  # Optional: appbacktest starts your app, polls url until ready, kills it on exit.
  # command: npm run dev
  # STRONGLY recommended for stateful apps — part of the determinism contract.
  # An endpoint that restores pristine state before each run:
  # resetHook: { method: POST, url: /api/test/reset }

${providerYaml}
  # Zero-key deterministic alternative (decisions from a recorded JSON file):
  # type: fixture
  # path: ./fixtures/my-scenario.json

personas:                  # reusable trait bundles (no goals here)
  casual_user:
    device: desktop
    patience: normal       # low=12 / normal=20 / high=30 max steps
    doubleClickChance: 0.2 # executor-level, seeded — a real human mistake
    uploadSizeKB: 400
    traits: ["not very technical", "in a hurry"]

scenarios:                 # a goal and its proof, side by side
  example_flow:
    persona: casual_user
    goal: >
      Sign in and change your display name to "Alex", then make sure it saved.
    checks:
      - { type: text, contains: "Saved" }
      # For toasts / auto-dismissing messages use transient, not text —
      # it asserts "the user was shown X" against the recorded trace:
      # - { type: transient, contains: "Profile saved" }
      # State assertions are the workhorse — the agent's opinion is never trusted:
      # - { type: http, url: /api/me, path: profile.displayName, equals: "Alex" }

runs: 1
browser: { headless: true, actionTimeoutMs: 8000 }

# Evidence (records, screenshots, replays) is written under outDir, which is
# resolved relative to THIS file. Testing a throwaway copy of an app? Point
# outDir somewhere durable or the replays are deleted along with the copy.
# outDir: /absolute/path/to/keep/evidence
`;

const GITIGNORE_STANZA = `
# AppBacktest artifacts (regressions/ is meant to be committed — it is your failure library)
.backtests/runs/
.backtests/reports/
`;

/**
 * Build the starter config from what the project actually says.
 *
 * Every inferred value is written with the note that produced it, so a wrong
 * guess is visible in the file rather than discovered three runs later. Nothing
 * is applied silently — this is a file the person is expected to edit.
 */
function buildConfig(project: DetectedProject, providerYaml: string): string {
  if (!project.framework && !project.command) return templateConfig(providerYaml);

  const scenarios = suggestScenarios(project);
  const notes = project.notes.map((n) => `#   - ${n}`).join("\n");
  const url = `http://localhost:${project.port ?? 3000}`;

  const scenarioBlock =
    scenarios.length > 0
      ? scenarios
          .map(
            (s) => `  ${s.key}:
    persona: casual_user
    goal: >
      ${s.goal}
    checks:
      # Replace with a check against your app's own state — the UI is exactly
      # what might be lying. e.g:
      # - { type: http, url: /api/me, path: email, equals: "new@example.com" }
      - { type: no_text, contains: "error" }`,
          )
          .join("\n")
      : `  example_flow:
    persona: casual_user
    goal: >
      Describe a task in plain English, the way you would brief a new hire.
    checks:
      - { type: no_text, contains: "error" }`;

  return `# AppBacktest configuration — https://github.com/JASGENIUS/AppBacktest
# Probes (AI-simulated users) pursue goals through your real UI; deterministic
# checks verify what actually happened; failures become replayable regressions.
#
# This file was generated from your project. What was inferred:
${notes}
#
# Check the url and command below before the first run — a wrong port fails
# fast and obviously, but a wrong command can start the wrong process.

app:
  name: ${project.framework ?? "My App"} app
  url: ${url}
${project.command ? `  command: ${project.command}\n` : ""}  # STRONGLY recommended for stateful apps — part of the determinism contract:
  # resetHook: { method: POST, url: /api/test/reset }

${providerYaml}
  # Zero-key deterministic alternative:
  # type: fixture
  # path: ./fixtures/my-scenario.json

personas:
  casual_user:
    device: desktop
    patience: normal
    doubleClickChance: 0.2
    readingTendency: 0.6   # skims — the page text is truncated before the model sees it
    traits: ["not very technical", "in a hurry"]

scenarios:
${scenarioBlock}

runs: 3
browser: { headless: true, actionTimeoutMs: 8000 }

# Evidence (records, screenshots, replays) is written under outDir, which is
# resolved relative to THIS file.
# outDir: /absolute/path/to/keep/evidence
`;
}

export interface InitOptions {
  /** The wizard's answer, when a human was there to give one. */
  provider?: WizardChoice;
}

export function initProject(cwd: string, opts: InitOptions = {}): void {
  const configPath = join(cwd, "appbacktest.yaml");
  if (existsSync(configPath)) {
    throw new Error("appbacktest.yaml already exists — refusing to overwrite it");
  }
  // Read the project rather than asking about it: the framework, the dev
  // script, the port and the routes are all already in the repository. The
  // provider is the one thing the repository cannot know, so it is the one
  // thing the wizard asks about — and its absence just means the default.
  const project = detectProject(cwd);
  writeFileSync(configPath, buildConfig(project, opts.provider?.providerYaml ?? DEFAULT_PROVIDER_YAML));

  mkdirSync(join(cwd, ".backtests", "runs"), { recursive: true });
  mkdirSync(join(cwd, ".backtests", "regressions"), { recursive: true });
  mkdirSync(join(cwd, ".backtests", "reports"), { recursive: true });
  writeFileSync(join(cwd, ".backtests", "regressions", ".gitkeep"), "");

  const gitignorePath = join(cwd, ".gitignore");
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  if (!existing.includes(".backtests/runs/")) {
    appendFileSync(gitignorePath, GITIGNORE_STANZA);
  }

  const envExample = join(cwd, ".env.example");
  if (!existsSync(envExample)) {
    writeFileSync(envExample, "# Only needed for provider.type: anthropic\nANTHROPIC_API_KEY=\n");
  }

  if (project.framework) {
    console.log(pc.green(`✓ appbacktest.yaml created — ${project.framework} detected`));
    for (const note of project.notes) console.log(pc.dim(`    ${note}`));
  } else {
    console.log(pc.green("✓ appbacktest.yaml created"));
  }
  console.log(pc.green("✓ .backtests/ tree created (runs/ + reports/ gitignored, regressions/ committed)"));
  console.log(pc.green("✓ .env.example created"));

  const secret = opts.provider?.env;
  if (secret) {
    // .env.example has always been written here; this is the first thing that
    // writes a real .env, so it is the first thing that has to protect it.
    const outcome = upsertEnvKey(cwd, secret.key, secret.value);
    ensureGitignored(cwd, ".env");
    console.log(reportEnvWrite(outcome, secret.key));
  }

  printNextSteps(opts.provider);
}

/**
 * Say what happened to the key. The refusals matter more than the success: a
 * key silently not written looks identical to a key written, right up until
 * the first run fails for a reason that points at the wrong thing.
 */
export function reportEnvWrite(outcome: UpsertOutcome, key: string): string {
  switch (outcome) {
    case "written":
      return pc.green(`✓ ${key} written to .env (.env added to .gitignore)`);
    case "kept-existing":
      return pc.yellow(`⚠ ${key} already had a value in .env — left it alone`);
    case "tracked-by-git":
      return pc.yellow(
        `⚠ .env is tracked by git — refusing to write ${key} into a committed file.\n` +
          `  Run: git rm --cached .env    then re-run, and the key will be written to an ignored .env.`,
      );
  }
}

function printNextSteps(choice?: WizardChoice): void {
  if (choice?.summary) console.log(pc.dim(`\n${choice.summary}`));
  const keyStep = choice?.env
    ? null
    : `Set your provider's API key in ${pc.bold(".env")} (or use the fixture provider)`;
  const steps = [
    `Edit ${pc.bold("appbacktest.yaml")} — point app.url at your app, write a goal + checks`,
    keyStep,
    `${pc.bold("npx appbacktest run")}   (add --headed to watch the browser)`,
  ].filter((s): s is string => s !== null);

  console.log("\nNext steps:");
  steps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
}
