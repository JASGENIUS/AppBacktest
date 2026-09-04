/**
 * `appbacktest init` — scaffolding, and what the wizard changes about it.
 *
 * The regression that matters most is the boring one: on a machine with no
 * TTY (CI, a container, `init --yes`) the output must be byte-for-byte what it
 * was before the wizard existed. A setup step that behaves differently in CI
 * than on a laptop is worse than no setup step.
 *
 * The rest is secret hygiene: the key lands in .env, .env lands in .gitignore,
 * and neither the key nor a second copy of anything lands twice.
 */
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initProject } from "../src/cli/init";
import { upsertEnvKey } from "../src/cli/envFile";
import { runProviderWizard } from "../src/cli/wizard";
import { loadConfig } from "../src/core/config";

function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "abt-init-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");

const CHOICE = {
  providerYaml: "provider:\n  type: openai_compatible\n  baseUrl: http://localhost:11434/v1\n  model: llama3.1",
  summary: "Keyless endpoint.",
};

describe("initProject without a wizard result", () => {
  it("still scaffolds a config with a provider — unchanged from before the wizard", async () => {
    const root = project();

    await initProject(root);

    expect(read(root, "appbacktest.yaml")).toContain("type: anthropic");
    expect(existsSync(join(root, ".backtests", "regressions"))).toBe(true);
  });

  it("writes no .env, because it was given no secret", async () => {
    const root = project();

    await initProject(root);

    expect(existsSync(join(root, ".env"))).toBe(false);
    expect(existsSync(join(root, ".env.example"))).toBe(true);
  });
});

describe("initProject with a wizard result", () => {
  it("writes the chosen provider instead of the default one", async () => {
    const root = project();

    await initProject(root, { provider: CHOICE });

    const config = read(root, "appbacktest.yaml");
    expect(config).toContain("type: openai_compatible");
    expect(config).toContain("model: llama3.1");
    // Exactly one provider block, not the chosen one appended after the default.
    expect(config.match(/^provider:/gm)).toHaveLength(1);
  });

  it("keeps the rest of the generated config intact", async () => {
    const root = project({ "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }) });

    await initProject(root, { provider: CHOICE });

    const config = read(root, "appbacktest.yaml");
    expect(config).toContain("type: openai_compatible");
    expect(config).toContain("personas:");
    expect(config).toContain("scenarios:");
    expect(config).toContain("Next.js");
  });

  it("puts the key in .env and nowhere else", async () => {
    const root = project();

    await initProject(root, {
      provider: { ...CHOICE, env: { key: "ANTHROPIC_API_KEY", value: "sk-ant-secret" } },
    });

    expect(read(root, ".env")).toContain("ANTHROPIC_API_KEY=sk-ant-secret");
    expect(read(root, "appbacktest.yaml")).not.toContain("sk-ant-secret");
  });

  it("gitignores .env once it contains a real key", async () => {
    const root = project();

    await initProject(root, {
      provider: { ...CHOICE, env: { key: "ANTHROPIC_API_KEY", value: "sk-ant-secret" } },
    });

    // init has always written .env.example; the wizard is the first thing to
    // write a real .env, so it is the first thing that has to protect it.
    expect(read(root, ".gitignore")).toContain(".env");
  });

  it("does not add a second .env rule to a .gitignore that already has one", async () => {
    const root = project({ ".gitignore": "node_modules/\n.env\n" });

    await initProject(root, {
      provider: { ...CHOICE, env: { key: "ANTHROPIC_API_KEY", value: "sk" } },
    });

    expect(read(root, ".gitignore").match(/^\.env$/gm)).toHaveLength(1);
  });
});

describe("every wizard answer produces a config the loader accepts", () => {
  // Asserting on substrings proves the words are present, not that the file is
  // valid. A block with the wrong indentation contains all the right words and
  // fails on run one, which is the failure the wizard exists to prevent.
  const answers: Array<[string, string[], Record<string, string>]> = [
    ["anthropic", ["1", ""], {}],
    ["openai", ["2", "", "gpt-x", ""], {}],
    ["openai_compatible", ["3", "https://api.example.com/v1", "m", "MY_KEY", ""], {}],
    ["openai_compatible, keyless", ["3", "http://localhost:11434/v1", "llama3.1", "none"], {}],
    ["not now", ["4"], {}],
  ];

  it.each(answers)("loads after answering %s", async (_name, script, env) => {
    const remaining = [...script];
    const choice = await runProviderWizard({
      io: { question: async () => remaining.shift() ?? "", write: () => {} },
      env,
      verify: async () => ({ ok: true, detail: "ok" }),
    });
    const root = project();

    initProject(root, { provider: choice });

    expect(() => loadConfig(join(root, "appbacktest.yaml"))).not.toThrow();
  });
});

describe("upsertEnvKey", () => {
  it("creates .env when there is none", () => {
    const root = project();

    const outcome = upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    expect(outcome).toBe("written");
    expect(read(root, ".env")).toBe("ANTHROPIC_API_KEY=sk-new\n");
  });

  it("appends without disturbing what is already there", () => {
    const root = project({ ".env": "DATABASE_URL=postgres://localhost/app\n" });

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    const env = read(root, ".env");
    expect(env).toContain("DATABASE_URL=postgres://localhost/app");
    expect(env).toContain("ANTHROPIC_API_KEY=sk-new");
  });

  it("adds the missing trailing newline rather than joining two lines", () => {
    const root = project({ ".env": "DATABASE_URL=postgres://localhost/app" });

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    expect(read(root, ".env")).toBe("DATABASE_URL=postgres://localhost/app\nANTHROPIC_API_KEY=sk-new\n");
  });

  it("fills in an empty key in a CRLF file instead of seeing a carriage return as a value", () => {
    const root = project({ ".env": "# windows editor\r\nANTHROPIC_API_KEY=\r\n" });

    const outcome = upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    // A bare `KEY=` followed by CRLF holds "\r", which trims to empty — but
    // only if something trims it. Otherwise the key looks set and is skipped.
    expect(outcome).toBe("written");
    expect(read(root, ".env")).toContain("ANTHROPIC_API_KEY=sk-new");
  });

  it("refuses to write a secret into a .env that git is already tracking", () => {
    const root = project({ ".env": "ANTHROPIC_API_KEY=\n" });

    const outcome = upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new", () => true);

    // .gitignore only stops a FUTURE `git add`. A .env committed before
    // anyone thought about it is still tracked, and the next `git add -u`
    // ships the key.
    expect(outcome).toBe("tracked-by-git");
    expect(read(root, ".env")).not.toContain("sk-new");
  });

  it("detects a really tracked .env, not just an injected opinion of one", () => {
    const root = project({ ".env": "ANTHROPIC_API_KEY=\n" });
    const git = (...args: string[]) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    git("add", "-f", ".env");

    // The default predicate shells out to git. Testing only the injected fake
    // would prove the branch works and leave the real detector unexercised.
    expect(upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new")).toBe("tracked-by-git");
    expect(read(root, ".env")).not.toContain("sk-new");
  });

  it("writes normally in a git repo where .env is not tracked", () => {
    const root = project({ ".env": "ANTHROPIC_API_KEY=\n" });
    spawnSync("git", ["init"], { cwd: root, stdio: "ignore" });

    expect(upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new")).toBe("written");
    expect(read(root, ".env")).toContain("sk-new");
  });

  it.skipIf(process.platform === "win32")("creates .env readable only by its owner", () => {
    const root = project();

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    // Shared CI runners and shared dev boxes both have other local accounts.
    expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("tightens permissions on a .env it did not create", () => {
    const root = project({ ".env": "DATABASE_URL=x\n" });
    chmodSync(join(root, ".env"), 0o644);

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    // `cp .env.example .env` is the common case, and writeFileSync's mode
    // option only applies when the file is created — so the append path has
    // to tighten the file explicitly or the key lands world-readable.
    expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("tightens permissions when filling in an empty key", () => {
    const root = project({ ".env": "ANTHROPIC_API_KEY=\n" });
    chmodSync(join(root, ".env"), 0o644);

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600);
  });

  it("keeps a CRLF file consistently CRLF when it rewrites a line", () => {
    const root = project({ ".env": "DATABASE_URL=x\r\nANTHROPIC_API_KEY=\r\n" });

    upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    const env = read(root, ".env");
    expect(env).toContain("ANTHROPIC_API_KEY=sk-new\r\n");
    expect(env).not.toMatch(/[^\r]\n/);
  });

  it("refuses to overwrite a key that already has a value", () => {
    const root = project({ ".env": "ANTHROPIC_API_KEY=sk-existing\n" });

    const outcome = upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    // Silently replacing someone's working key is the worst outcome here.
    expect(outcome).toBe("kept-existing");
    expect(read(root, ".env")).toContain("sk-existing");
    expect(read(root, ".env")).not.toContain("sk-new");
  });

  it("fills in a key that was declared but left empty", () => {
    const root = project({ ".env": "# from .env.example\nANTHROPIC_API_KEY=\n" });

    const outcome = upsertEnvKey(root, "ANTHROPIC_API_KEY", "sk-new");

    expect(outcome).toBe("written");
    expect(read(root, ".env")).toContain("ANTHROPIC_API_KEY=sk-new");
    expect(read(root, ".env").match(/^ANTHROPIC_API_KEY=/gm)).toHaveLength(1);
  });
});
