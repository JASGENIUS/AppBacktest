#!/usr/bin/env node
/**
 * Full feature verification for AppBacktest.
 *
 * Exercises every user-facing capability end to end against the bundled
 * example apps using the fixture provider — deterministic, offline, free —
 * and prints a pass/fail matrix. Live-LLM providers are verified separately
 * (they need a key and a network).
 *
 *   node scripts/verify-features.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const CLI = join(ROOT, "dist", "cli", "index.js");
const POD = "examples/pod-app/appbacktest.yaml";
// Zero-key deterministic variant — verification must not depend on a live LLM.
const COVE = "examples/expense-app/appbacktest.fixture.yaml";
const POD_OUT = join(ROOT, "examples/pod-app/.backtests");
const COVE_OUT = join(ROOT, "examples/expense-app/.backtests");
const LAYOUT = "examples/layout-app/appbacktest.yaml";
const LAYOUT_OUT = join(ROOT, "examples/layout-app/.backtests");

const results = [];
let currentGroup = "";

const group = (name) => {
  currentGroup = name;
  console.log(`\n\x1b[1m${name}\x1b[0m`);
};

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ group: currentGroup, name, ok: true });
    console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? `  \x1b[2m${detail}\x1b[0m` : ""}`);
  } catch (err) {
    results.push({ group: currentGroup, name, ok: false, err: String(err.message ?? err) });
    console.log(`  \x1b[31m✗\x1b[0m ${name}\n      \x1b[31m${String(err.message ?? err).slice(0, 300)}\x1b[0m`);
  }
}

/** Run the CLI; returns {code, out}. Never throws on non-zero exit. */
function cli(args, env = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, ...env, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
    });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/**
 * Run the CLI and REQUIRE the expected exit code. Without this a failed
 * command silently leaves the previous report on disk and every later
 * assertion reads stale data — a verification that flatters itself.
 */
function cliOk(args, expectedCode = 0, env = {}) {
  const r = cli(args, env);
  assert(
    r.code === expectedCode,
    `\`${args.join(" ")}\` exited ${r.code}, expected ${expectedCode}\n${r.out.slice(-500)}`,
  );
  return r;
}

/** Read latest.json and prove it was written by the command we just ran. */
function freshReport(outDir, notOlderThanMs = 10 * 60 * 1000) {
  const path = join(outDir, "reports/latest.json");
  assert(existsSync(path), `no report at ${path}`);
  const rep = readJson(path);
  const age = Date.now() - Date.parse(rep.finishedAt);
  assert(
    Number.isFinite(age) && age >= 0 && age < notOlderThanMs,
    `report is stale (finishedAt ${rep.finishedAt}) — the command under test did not write it`,
  );
  return rep;
}
const latestReport = (outDir) => freshReport(outDir);

// ---------------------------------------------------------------------------
group("CLI scaffolding");

check("init creates config, artifact tree and gitignore split", () => {
  const dir = mkdtempSync(join(tmpdir(), "abt-verify-"));
  try {
    const r = execFileSync(process.execPath, [CLI, "init"], { cwd: dir, encoding: "utf8" });
    assert(existsSync(join(dir, "appbacktest.yaml")), "appbacktest.yaml missing");
    assert(existsSync(join(dir, ".backtests/regressions")), "regressions dir missing");
    const gitignore = readFileSync(join(dir, ".gitignore"), "utf8");
    assert(gitignore.includes(".backtests/runs/"), "runs/ not gitignored");
    assert(!gitignore.includes(".backtests/regressions"), "regressions must stay committed");
    assert(r.includes("Next steps"), "no guidance printed");
    return "yaml + tree + gitignore";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check("init refuses to overwrite an existing config", () => {
  const dir = mkdtempSync(join(tmpdir(), "abt-verify-"));
  try {
    writeFileSync(join(dir, "appbacktest.yaml"), "app: {}");
    let failed = false;
    try {
      execFileSync(process.execPath, [CLI, "init"], { cwd: dir, encoding: "utf8", stdio: "pipe" });
    } catch {
      failed = true;
    }
    assert(failed, "init overwrote an existing config");
    return "refuses to clobber";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
group("Discovery run (POD app, fixture provider)");

let podReport;
check("run discovers the planted duplicate-submit bug", () => {
  rmSync(join(POD_OUT, "runs"), { recursive: true, force: true });
  const r = cli(["run", "--config", POD, "--seed", "555001"]);
  assert(r.code === 2, `expected exit 2 (two failed runs), got ${r.code}`);
  assert(/DISCREPANCY/.test(r.out), "no discrepancy reported");
  podReport = latestReport(POD_OUT);
  assert(podReport.totals.total === 3, `expected 3 runs, got ${podReport.totals.total}`);
  assert(podReport.totals.discrepancies === 2, `expected 2 discrepancies, got ${podReport.totals.discrepancies}`);
  return `3 runs · 1 pass · 2 discrepancies · exit ${r.code}`;
});

check("exit code equals the number of failed runs (CI contract)", () => {
  assert(podReport.totals.failed === 2, "expected 2 failures");
  return "exit 2 == 2 failed";
});

check("evidence bundle written per run (record + screenshots + replay)", () => {
  const runDir = join(POD_OUT, "runs", podReport.runs[0].runId);
  assert(existsSync(join(runDir, "record.json")), "record.json missing");
  assert(existsSync(join(runDir, "steps/000.png")), "step screenshot missing");
  assert(existsSync(join(runDir, "replay.html")), "replay.html missing");
  const rec = readJson(join(runDir, "record.json"));
  assert(rec.formatVersion === 1, "bad format version");
  assert(rec.steps.every((s) => !s.screenshot || /^steps\/\d+\.png$/.test(s.screenshot)), "screenshot paths not POSIX-relative");
  assert(rec.checks.length > 0, "frozen checks missing from record");
  return `${rec.steps.length} steps · frozen checks · POSIX paths`;
});

check("seeded perturbation fires deterministically", () => {
  const withDouble = podReport.runs.filter((r) => {
    const rec = readJson(join(POD_OUT, "runs", r.runId, "record.json"));
    return rec.steps.some((s) => s.perturbations.some((p) => p.kind === "double_click"));
  });
  assert(withDouble.length === 2, `expected 2 runs with a double-click, got ${withDouble.length}`);
  return "2 of 3 runs double-clicked (seed 555001)";
});

// ---------------------------------------------------------------------------
group("Check types");

check("all check types evaluate (url, text, no_text, transient, element, no_element, http)", () => {
  const cfgPath = join(ROOT, "examples/pod-app/appbacktest.checks.yaml");
  const cfg = `app:
  name: POD Demo
  url: http://localhost:4173
  command: node server.js
  resetHook: { method: POST, url: /api/reset }
provider: { type: fixture, path: ./fixtures/driver.json }
personas:
  driver: { device: desktop, patience: normal, doubleClickChance: 0.0, uploadSizeKB: 100 }
scenarios:
  all_checks:
    persona: driver
    goal: Upload a proof-of-delivery photo for load #38419 and confirm it was accepted.
    checks:
      - { type: url, contains: "/loads/" }
      - { type: text, contains: "Proof of delivery" }
      - { type: no_text, contains: "Internal Server Error" }
      - { type: transient, contains: "Upload received" }
      - { type: element, role: button, name: "Upload POD" }
      - { type: no_element, role: button, name: "Delete everything" }
      - { type: http, url: /api/loads/38419/pods, count: 1 }
      - { type: http, url: /api/loads/38419, path: "status", equals: "in_transit" }
      - { type: http, url: /api/loads/99999, expectStatus: 404 }
runs: 1
browser: { headless: true, actionTimeoutMs: 8000 }
`;
  writeFileSync(cfgPath, cfg);
  try {
    const r = cli(["run", "--config", "examples/pod-app/appbacktest.checks.yaml", "--seed", "424242"]);
    const rep = latestReport(POD_OUT);
    const run = rep.runs.find((x) => x.scenarioKey === "all_checks");
    assert(run, "scenario did not run");
    const rec = readJson(join(POD_OUT, "runs", run.runId, "record.json"));
    const kinds = rec.evaluation.checkResults.map((c) => c.check.type);
    for (const t of ["url", "text", "no_text", "transient", "element", "no_element", "http"]) {
      assert(kinds.includes(t), `check type ${t} never evaluated`);
    }
    const errored = rec.evaluation.checkResults.filter((c) => c.errored);
    assert(errored.length === 0, `checks errored: ${errored.map((c) => c.detail).join("; ")}`);
    const failed = rec.evaluation.checkResults.filter((c) => !c.passed);
    assert(failed.length === 0, `checks failed: ${failed.map((c) => JSON.stringify(c.check) + " -> " + c.detail).join("; ")}`);
    assert(r.code === 0, `expected clean pass, exit ${r.code}`);
    return `9 checks · 7 types · all passed`;
  } finally {
    rmSync(cfgPath, { force: true });
  }
});

// ---------------------------------------------------------------------------
group("Replay, promote, regression");

let promotedId;
check("strict replay reproduces the discovered failure (no LLM)", () => {
  const failed = podReport.runs.find((r) => r.discrepancy);
  assert(failed, "no failing run to replay");
  promotedId = failed.runId;
  const r = cli(["replay", promotedId, "--config", POD]);
  assert(r.code === 1, `expected exit 1 (REPRODUCED), got ${r.code}`);
  assert(/REPRODUCED/.test(r.out), "did not report REPRODUCED");
  return "REPRODUCED · exit 1";
});

check("replay draws no randomness and consults no provider", () => {
  const dir = join(POD_OUT, "runs");
  const replayRecs = readdirSync(dir)
    .map((d) => join(dir, d, "record.json"))
    .filter((p) => existsSync(p))
    .map((p) => readJson(p))
    .filter((rec) => rec.replayOf === promotedId);
  assert(replayRecs.length > 0, "no replay record written");
  assert(replayRecs.every((rec) => rec.provider.type === "strict-replay"), "replay used a live provider");
  return "provider = strict-replay";
});

check("promote copies the run into the committed failure library", () => {
  // Only clear the fixture this check is about to create — NOT the whole
  // directory. `regressions/` is the committed failure library the tool tells
  // users to keep under review, and wiping it left every contributor with a
  // dirty tree and a deleted fixture after running verification. The script
  // must leave the repository exactly as it found it.
  rmSync(join(POD_OUT, "regressions", promotedId), { recursive: true, force: true });
  const r = cli(["promote", promotedId, "--config", POD]);
  assert(r.code === 0, `promote failed: ${r.out.slice(0, 200)}`);
  assert(existsSync(join(POD_OUT, "regressions", promotedId, "record.json")), "fixture not written");
  return `fixture ${promotedId.slice(0, 24)}…`;
});

check("regression gate is RED while the bug is present", () => {
  const r = cli(["regression", "--config", POD]);
  // The gate being RED is the property under test; the exit code is a COUNT of
  // reproducing fixtures, so asserting exactly 1 silently assumed the library
  // held exactly one. That only held because this script used to wipe the
  // committed fixtures first, which is the behaviour it now no longer has.
  assert(r.code >= 1, `expected a non-zero (red) gate, got ${r.code}`);
  assert(/REPRODUCED/.test(r.out), "fixture did not reproduce");
  return `✗ REPRODUCED · exit ${r.code}`;
});

check("regression gate turns GREEN when the bug is fixed", () => {
  const r = cli(["regression", "--config", POD], { FIXED: "1" });
  assert(r.code === 0, `expected exit 0, got ${r.code}: ${r.out.slice(0, 300)}`);
  assert(/FIXED/.test(r.out), "fixture did not flip to FIXED");
  return "✓ FIXED · exit 0";
});

check("list shows runs and promoted fixtures", () => {
  const r = cli(["list", "--config", POD]);
  assert(r.code === 0, "list failed");
  assert(/runs:/.test(r.out) && /regressions:/.test(r.out), "sections missing");
  assert(r.out.includes(promotedId), "promoted fixture not listed");
  // Last check that needs it, so remove the fixture this run created. Leaving
  // it behind would add an untracked directory to the repository on every
  // verification, which is how the committed library drifts in the first place.
  rmSync(join(POD_OUT, "regressions", promotedId), { recursive: true, force: true });
  return "runs + regressions listed";
});

// ---------------------------------------------------------------------------
group("Findings, evidence and replay viewer");

let coveReport;
check("Cove run produces categorised findings", () => {
  rmSync(join(COVE_OUT, "runs"), { recursive: true, force: true });
  // Exit code is the failure count; the planted bug means this is expected to fail.
  const r = cli(["run", "--config", COVE, "--seed", "555001"]);
  assert(r.code > 0, `expected the planted bug to fail the run, exit ${r.code}\n${r.out.slice(-400)}`);
  coveReport = latestReport(COVE_OUT);
  assert(coveReport.findings.length > 0, "no findings produced");
  assert(coveReport.findingCounts, "findingCounts missing");
  const cats = new Set(coveReport.findings.map((f) => f.category));
  assert(cats.size >= 1, "no categories assigned");
  return `${coveReport.findings.length} findings · categories: ${[...cats].join(", ")}`;
});

check("every finding carries reproduction, evidence, confidence and occurrences", () => {
  for (const f of coveReport.findings) {
    assert(typeof f.confidence === "number" && f.confidence > 0 && f.confidence <= 1, `bad confidence on ${f.id}`);
    assert(f.evidence.length > 0, `no evidence on ${f.id}`);
    assert(f.occurrences.length > 0, `no occurrences on ${f.id}`);
    assert(/\d+ \/ \d+ attempts/.test(f.reproducedIn), `bad reproducedIn on ${f.id}`);
    assert(f.sourceModified === false, `sourceModified must be false on ${f.id}`);
  }
  return `${coveReport.findings.length} findings fully evidenced`;
});

check("findings carry a replay clip anchored to the failure moment", () => {
  const withClip = coveReport.findings.filter((f) => f.occurrences.some((o) => o.clip));
  assert(withClip.length > 0, "no finding carries a clip");
  const clip = withClip[0].occurrences.find((o) => o.clip).clip;
  assert(clip.entries.length > 0, "clip has no timeline entries");
  assert(clip.startMs <= clip.focusMs && clip.focusMs <= clip.endMs, "clip window malformed");
  return `clip ${clip.entries.length} entries · window ${clip.startMs}–${clip.endMs}ms`;
});

check("replay viewer is self-contained and references real screenshots", () => {
  const runId = coveReport.runs[0].runId;
  const html = readFileSync(join(COVE_OUT, "runs", runId, "replay.html"), "utf8");
  assert(html.startsWith("<!doctype html>"), "not an html document");
  assert(!/<script src=|href="https?:|src="https?:/.test(html), "viewer loads external resources");
  const shot = /src="(steps\/\d+\.png)"/.exec(html) ?? html.match(/steps\\\/\d+\.png/);
  assert(html.includes("steps/"), "no screenshot references");
  assert(existsSync(join(COVE_OUT, "runs", runId, "steps")), "screenshots dir missing");
  return "offline · file:// safe · screenshots present";
});

check("HTML report orders problems before recommendations", () => {
  const html = readFileSync(join(COVE_OUT, "reports/latest.html"), "utf8");
  const iBug = html.indexOf("FUNCTIONAL BUGS");
  const iUsability = html.indexOf("USABILITY ISSUES");
  const iQol = html.indexOf("QUALITY-OF-LIFE");
  const order = [iBug, iUsability, iQol].filter((i) => i >= 0);
  const sorted = [...order].sort((a, b) => a - b);
  assert(JSON.stringify(order) === JSON.stringify(sorted), "recommendations appear before real problems");
  assert(html.includes("Open Replay"), "no replay link in report");
  assert(html.includes("Source code modified: no"), "missing source-untouched statement");
  return "problems → usability → QoL";
});

check("report command re-derives everything offline (no app, no LLM)", () => {
  rmSync(join(COVE_OUT, "reports/latest.html"), { force: true });
  const r = cli(["report", "--config", COVE]);
  assert(r.code === 0, `report failed: ${r.out.slice(0, 200)}`);
  assert(existsSync(join(COVE_OUT, "reports/latest.html")), "html not regenerated");
  return "regenerated from recorded runs";
});

// ---------------------------------------------------------------------------
group("UX recommendations");

/**
 * Re-derive the report with a different ux block. The base config already
 * defines `ux:`, so it must be REPLACED — appending a second key is a
 * duplicate-key YAML error, which would fail the command and leave the
 * previous report in place.
 */
function reportWithUx(level, extra = "") {
  const rel = "examples/expense-app/appbacktest.ux.yaml";
  const path = join(ROOT, rel);
  const base = readFileSync(join(ROOT, COVE), "utf8")
    // Drop the existing ux block. \r? matters: on a Windows checkout git
    // hands these files back as CRLF, so a bare \n never matches, the strip
    // silently does nothing, and the appended key below produces a duplicate
    // that fails YAML parsing. CI runs on Linux and never saw it.
    .replace(/^ux:\r?\n(?:[ \t]+.*\r?\n?)*/m, "")
    .trimEnd();
  writeFileSync(path, `${base}\n\nux: { level: ${level}${extra} }\n`);
  try {
    cliOk(["report", "--config", rel]);
    return latestReport(COVE_OUT);
  } finally {
    rmSync(path, { force: true });
  }
}

check("conservative level surfaces evidence-backed usability findings", () => {
  const rep = reportWithUx("conservative");
  const ux = rep.findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation");
  assert(ux.length > 0, "no UX findings at conservative");
  for (const f of ux) {
    assert(f.userImpact, `no userImpact on ${f.id}`);
    assert(f.suggestion, `no suggestion on ${f.id}`);
    assert(f.evidence.length > 0, `no evidence on ${f.id}`);
  }
  return `${ux.length} UX finding(s), each with impact + suggestion + evidence`;
});

check("off disables the system entirely", () => {
  const rep = reportWithUx("off");
  const ux = rep.findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation");
  assert(ux.length === 0, `expected 0 UX findings, got ${ux.length}`);
  const bugs = rep.findings.filter((f) => f.category !== "usability" && f.category !== "qol_recommendation");
  assert(bugs.length > 0, "bug detection must be unaffected by ux: off");
  return `0 UX findings · ${bugs.length} bug finding(s) still reported`;
});

check("detailed surfaces at least as much as conservative", () => {
  const cons = reportWithUx("conservative").findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation").length;
  const det = reportWithUx("detailed", ", maxRecommendations: 10").findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation").length;
  assert(det >= cons, `detailed (${det}) surfaced fewer than conservative (${cons})`);
  return `conservative ${cons} → detailed ${det}`;
});

check("confidence threshold suppresses low-confidence friction", () => {
  const rep = reportWithUx("detailed", ", minConfidence: 0.99, maxRecommendations: 10");
  const ux = rep.findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation");
  assert(ux.length === 0, `threshold ignored: ${ux.length} findings survived minConfidence 0.99`);
  return "minConfidence 0.99 → 0 findings";
});

check("hard cap limits recommendation volume", () => {
  const rep = reportWithUx("detailed", ", maxRecommendations: 1");
  const ux = rep.findings.filter((f) => f.category === "usability" || f.category === "qol_recommendation");
  assert(ux.length <= 1, `cap ignored: ${ux.length} findings`);
  return `maxRecommendations 1 → ${ux.length}`;
});

// ---------------------------------------------------------------------------
group("Multi-user (concurrent) scenarios");

const SUPPORT = "examples/support-app/appbacktest.concurrent.yaml";
const SUPPORT_OUT = join(ROOT, "examples/support-app/.backtests");

check("two probes interleave on a seeded schedule", () => {
  rmSync(join(SUPPORT_OUT, "runs"), { recursive: true, force: true });
  const r = cli(["run", "--config", SUPPORT, "--seed", "606060"]);
  assert(r.code > 0, `expected the lost update to fail the run, exit ${r.code}`);
  const rep = freshReport(SUPPORT_OUT);
  const runDir = join(SUPPORT_OUT, "runs", rep.runs[0].runId);
  const rec = readJson(join(runDir, "record.json"));
  const actors = [...new Set(rec.steps.map((s) => s.actor).filter(Boolean))];
  assert(actors.length === 2, `expected 2 actors in the trace, got ${actors.join(",") || "none"}`);
  // Interleaved, not sequential: both actors act before either finishes.
  const seq = rec.steps.map((s) => s.actor);
  const firstA = seq.indexOf(actors[0]);
  const lastA = seq.lastIndexOf(actors[0]);
  const firstB = seq.indexOf(actors[1]);
  assert(firstB > firstA && firstB < lastA, "actors ran sequentially, not interleaved");
  return `${actors.join(" + ")} · ${rec.steps.length} interleaved steps`;
});

check("each user gets an isolated session (own browser context)", () => {
  const rep = freshReport(SUPPORT_OUT);
  const rec = readJson(join(SUPPORT_OUT, "runs", rep.runs[0].runId, "record.json"));
  // Both signed in independently; if they shared a context the second login
  // would have replaced the first and only one identity would appear.
  const typed = rec.steps.filter((s) => s.action.kind === "type").map((s) => s.action.text);
  assert(typed.includes("ana@meridian.test"), "ana never signed in");
  assert(typed.includes("ben@meridian.test"), "ben never signed in");
  assert(!typed.includes("support123"), "a password reached the trace unmasked");
  return "separate logins · passwords masked";
});

check("the lost update is caught as a critical discrepancy", () => {
  const rep = freshReport(SUPPORT_OUT);
  assert(rep.totals.discrepancies >= 1, "no discrepancy raised for the lost update");
  const critical = rep.findings.filter((f) => f.category === "critical_failure");
  assert(critical.length > 0, "lost update was not reported as a critical failure");
  const trail = critical[0].reproduction.join(" ");
  assert(/\[(ana|ben)\]/.test(trail), "reproduction does not attribute steps to actors");
  return `${critical.length} critical · reproduction names each actor`;
});

check("fixing the concurrency bug turns the run green", () => {
  const r = cli(["run", "--config", SUPPORT, "--seed", "606060"], { FIXED: "1" });
  assert(r.code === 0, `expected a clean pass with FIXED=1, exit ${r.code}\n${r.out.slice(-400)}`);
  const rep = freshReport(SUPPORT_OUT);
  assert(rep.totals.passed === 1 && rep.totals.discrepancies === 0, "control run was not clean");
  return "optimistic locking + retry → PASS";
});

// ---------------------------------------------------------------------------
group("Read-only source correlation");

check("source correlation attaches code locations without touching code", () => {
  const path = join(ROOT, "examples/expense-app/appbacktest.src.yaml");
  const base = readFileSync(join(ROOT, COVE), "utf8");
  writeFileSync(path, `${base}\nsource: { enabled: true, root: . }\n`);
  const before = readFileSync(join(ROOT, "examples/expense-app/public/form.js"), "utf8");
  try {
    cli(["report", "--config", "examples/expense-app/appbacktest.src.yaml"]);
    const rep = latestReport(COVE_OUT);
    const withRefs = rep.findings.filter((f) => f.codeRefs.length > 0);
    assert(withRefs.length > 0, "no code references produced");
    for (const f of withRefs) {
      for (const ref of f.codeRefs) {
        assert(ref.path && ref.why, "code ref missing path/why");
        assert(!ref.path.startsWith("/") && !/^[A-Za-z]:/.test(ref.path), "code ref path is absolute");
      }
    }
    const after = readFileSync(join(ROOT, "examples/expense-app/public/form.js"), "utf8");
    assert(before === after, "SOURCE FILE WAS MODIFIED — this must never happen");
    return `${withRefs.length} finding(s) with code refs · source byte-identical`;
  } finally {
    rmSync(path, { force: true });
  }
});

// ---------------------------------------------------------------------------
group("Project detection");

check("init reads the project instead of asking about it", () => {
  const dir = mkdtempSync(join(tmpdir(), "abt-detect-"));
  try {
    mkdirSync(join(dir, "app", "pricing"), { recursive: true });
    writeFileSync(join(dir, "app", "pricing", "page.tsx"), "");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0" }, scripts: { dev: "next dev --port 4200" } }),
    );
    const out = execFileSync(process.execPath, [CLI, "init"], { cwd: dir, encoding: "utf8" });
    const yaml = readFileSync(join(dir, "appbacktest.yaml"), "utf8");
    assert(out.includes("Next.js detected"), "framework not detected");
    // A port written into the dev script must beat the framework default,
    // or the generated config points at nothing.
    assert(yaml.includes("http://localhost:4200"), "port from --port not used");
    assert(yaml.includes("command: npm run dev"), "dev command not detected");
    assert(yaml.includes("port 4200 read from the script"), "inference not labelled in the file");
    assert(yaml.includes("find_pricing"), "route did not produce a starter scenario");
    return "framework + port + command + route-derived scenario";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check("a project it cannot read produces a template, not a guess", () => {
  const dir = mkdtempSync(join(tmpdir(), "abt-detect-"));
  try {
    execFileSync(process.execPath, [CLI, "init"], { cwd: dir, encoding: "utf8" });
    const yaml = readFileSync(join(dir, "appbacktest.yaml"), "utf8");
    assert(yaml.includes("http://localhost:3000"), "no default url");
    assert(!yaml.includes("was generated from your project"), "claimed detection that did not happen");
    return "falls back to the template";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
group("Visual defects");

check("a run that passes every functional check still reports layout defects", () => {
  cliOk(["run", "--config", LAYOUT], 0);
  const rep = latestReport(LAYOUT_OUT);
  const visual = rep.findings.filter((f) => f.category === "visual_bug");
  const kinds = new Set(visual.map((f) => f.id.replace(/^visual-/, "").replace(/-[0-9a-f]+$/, "")));
  assert(rep.totals.failed === 0, "the flow itself should pass on the broken build");
  assert(kinds.size === 5, `expected all 5 detections, got ${[...kinds].join(", ")}`);
  const offscreen = visual.find((f) => f.id.includes("offscreen_control"));
  assert(offscreen?.severity === "high", "an unreachable control is a functional loss");
  return `${visual.length} visual finding(s) on a PASSING run`;
});

check("fixing only the stylesheet clears every visual finding", () => {
  // The strongest evidence these are real: same markup, same behaviour, same
  // green checks — and the findings disappear.
  cliOk(["run", "--config", LAYOUT], 0, { FIXED: "1" });
  const rep = latestReport(LAYOUT_OUT);
  const visual = rep.findings.filter((f) => f.category === "visual_bug");
  assert(rep.totals.passed === rep.totals.total, "the fixed build must still pass");
  assert(visual.length === 0, `${visual.length} visual finding(s) survived the fix`);
  return "5 → 0 with the functional checks unchanged";
});

// ---------------------------------------------------------------------------
group("Comparing two builds");

const builds = [];
function serveLayout(port, env) {
  const proc = spawn(process.execPath, ["server.js"], {
    cwd: join(ROOT, "examples/layout-app"),
    env: { ...process.env, PORT: String(port), ...env },
    stdio: "ignore",
    // POSIX: own process group, so the whole tree dies with it. On Windows a
    // detached child opens a console window, so it is killed by handle.
    detached: process.platform !== "win32",
  });
  builds.push(proc);
  return proc;
}

async function waitForPort(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://localhost:${port}/`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`nothing listening on ${port}`);
}

async function stopBuilds() {
  for (const proc of builds) {
    if (proc.exitCode !== null || proc.killed) continue;
    const ended = new Promise((r) => proc.once("exit", r));
    // Kill the GROUP on POSIX: killing the pid alone orphans the real server,
    // which a later run then adopts and tests instead of the fresh one.
    try {
      if (process.platform !== "win32" && proc.pid) process.kill(-proc.pid, "SIGTERM");
      else proc.kill();
    } catch {
      /* already gone */
    }
    await Promise.race([ended, sleep(3000)]);
  }
}

serveLayout(4185, {});
serveLayout(4186, { FIXED: "1" });
await waitForPort(4185);
await waitForPort(4186);

try {
  check("compare runs the identical seeded population against both builds", () => {
    const r = cli(["compare", "--config", LAYOUT, "--a", "http://localhost:4185", "--b", "http://localhost:4186", "--seed", "900001"]);
    assert(r.code === 0, `compare exited ${r.code} comparing broken → fixed
${r.out.slice(-400)}`);
    assert(/identical population on both sides/.test(r.out), "seed sharing not stated");
    assert(/visual defects\s+5\s+0/.test(r.out), `visual defects not counted
${r.out}`);
    return "5 → 0 visual defects, same seed both sides";
  });

  check("compare exits non-zero when the second build is the worse one", () => {
    // Swapping the sides must flip the verdict, or the gate is decorative.
    const r = cli(["compare", "--config", LAYOUT, "--a", "http://localhost:4186", "--b", "http://localhost:4185", "--seed", "900001"]);
    assert(r.code > 0, "regression did not fail the gate");
    assert(/Build B is worse/.test(r.out), "regression not stated in words");
    return `exit ${r.code} · gates a deploy`;
  });

  check("compare always labels the numbers as simulated", () => {
    const r = cli(["compare", "--config", LAYOUT, "--a", "http://localhost:4185", "--b", "http://localhost:4186", "--seed", "900001"]);
    assert(/simulated users/i.test(r.out), "synthetic numbers presented without the label");
    return "disclaimer printed every time";
  });
} finally {
  await stopBuilds();
}

// ---------------------------------------------------------------------------
group("Database checks — the independent oracle");

const LEDGER = "examples/ledger-app/appbacktest.yaml";
const LEDGER_OUT = join(ROOT, "examples/ledger-app/.backtests");
const LEDGER_ENV = { LEDGER_DB: join(ROOT, "examples/ledger-app/ledger.db") };

check("a db check catches a bug the app's own API denies", () => {
  // The whole argument for this feature: the UI says one order, GET
  // /api/orders says one order, and the orders table has two.
  const r = cli(["run", "--config", LEDGER], LEDGER_ENV);
  assert(r.code === 1, `expected 1 failed run, got exit ${r.code}
${r.out.slice(-400)}`);
  const rep = latestReport(LEDGER_OUT);
  const results = rep.runs[0];
  assert(rep.totals.discrepancies === 1, "a double write the app denies is a discrepancy");

  const record = readJson(join(LEDGER_OUT, "runs", results.runId, "record.json"));
  // Scenario checks only. Invariant results share the same check TYPES, so
  // keying the whole list by type lets an invariant overwrite the scenario
  // check it happens to match and the assertion below silently changes
  // meaning.
  const byType = Object.fromEntries(
    record.evaluation.checkResults.filter((c) => !c.invariant).map((c) => [c.check.type, c]),
  );
  // The http check PASSING is the point. If it ever fails, the demo has
  // stopped demonstrating anything.
  assert(byType.http?.passed === true, "the app's own API must still report success");
  assert(byType.text?.passed === true, "the UI must still report success");
  assert(byType.db?.passed === false, "the db check must be the one that fails");
  assert(byType.db.actual === 2, `db check should see 2 rows, saw ${byType.db.actual}`);
  return "http says 1 · UI says 1 · database says 2";
});

check("the same run passes once the database enforces uniqueness", () => {
  cliOk(["run", "--config", LEDGER], 0, { ...LEDGER_ENV, FIXED: "1" });
  const rep = latestReport(LEDGER_OUT);
  assert(rep.totals.passed === 1 && rep.totals.failed === 0, "fixed build must pass");
  return "unique index → all three checks agree";
});

check("a db check that could write is refused before anything runs", () => {
  // Rejected at config load, not mid-run: a query that can never be allowed
  // should fail before a browser is even launched.
  const dir = mkdtempSync(join(tmpdir(), "abt-db-"));
  try {
    const base = readFileSync(join(ROOT, LEDGER), "utf8");
    const evil = base.replace(
      /- \{ type: db, query: "select id from orders where ref = \?".*\}/,
      '- { type: db, query: "delete from orders", count: 0 }',
    );
    assert(evil !== base, "test did not manage to inject the write query");
    const cfgPath = join(dir, "appbacktest.yaml");
    writeFileSync(cfgPath, evil);
    const r = cli(["run", "--config", cfgPath], LEDGER_ENV);
    assert(r.code !== 0, "a writing db check must not be accepted");
    assert(/never writes to your database/i.test(r.out), `no explanation given:
${r.out.slice(-300)}`);
    return "rejected at config load, with the reason";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
group("Storage checks — the oracle for apps with no server to ask");

const NOTES = "examples/storage-app/appbacktest.yaml";
const NOTES_OUT = join(ROOT, "examples/storage-app/.backtests");

check("a storage check catches a bug no page-level check can see", () => {
  // Field Notes has no API and no database. persist() snapshots the list one
  // line before the new note joins it, so what is on screen and what is on the
  // device disagree — and only one of them is what the user has tomorrow.
  const r = cli(["run", "--config", NOTES]);
  assert(r.code === 1, `expected 1 failed run, got exit ${r.code}
${r.out.slice(-400)}`);
  const rep = latestReport(NOTES_OUT);
  assert(rep.totals.discrepancies === 1, "a note that renders but never persists is a discrepancy");

  const record = readJson(join(NOTES_OUT, "runs", rep.runs[0].runId, "record.json"));
  const byKey = Object.fromEntries(
    record.evaluation.checkResults.map((c) => [c.check.area ?? c.check.type, c]),
  );
  // The page-level checks PASSING is the point. The UI is not lying; it simply
  // cannot tell rendered from saved.
  assert(byKey.transient?.passed === true, "the toast must still fire");
  assert(byKey.text?.passed === true, "the note must still be on screen");
  assert(byKey.local?.passed === false, "the localStorage check must be the one that fails");
  assert(byKey.local.actual === "[]", `localStorage should be empty, was ${byKey.local.actual}`);
  return "toast fires · note on screen · localStorage empty";
});

check("IndexedDB is read live, and passes while the note beside it fails", () => {
  // Same run: the attachment saved and the note did not. That asymmetry is the
  // failure a driver actually meets, and it also proves the IndexedDB read
  // path runs against a real browser rather than only against a stub.
  const rep = latestReport(NOTES_OUT);
  const record = readJson(join(NOTES_OUT, "runs", rep.runs[0].runId, "record.json"));
  const idb = record.evaluation.checkResults.find((c) => c.check.area === "indexeddb");
  assert(idb, "no indexeddb check in the record");
  assert(idb.errored === false, `indexeddb read errored: ${idb.detail}`);
  assert(idb.passed === true, "the attachment must have saved");
  assert(/"noteId"/.test(idb.actual), `expected a real record back, got ${idb.actual}`);
  return "attachment survived, note did not";
});

check("the same run passes once the two lines are in the right order", () => {
  cliOk(["run", "--config", NOTES], 0, { FIXED: "1" });
  const rep = latestReport(NOTES_OUT);
  assert(rep.totals.passed === 1 && rep.totals.failed === 0, "fixed build must pass");
  return "persist() after push -> screen and device agree";
});

check("a probe can sign a canvas pad, and the signature reaches the device", () => {
  // Canvas was a total blind spot: the pad was not merely undrawable, it was
  // invisible to perception, so a probe could not know a signature was being
  // asked for. This runs the fixture's `draw` decision against the real pad
  // and then asserts the persisted note carries the signature — ink on screen
  // that never reached storage would be the same class of bug this example
  // exists to demonstrate.
  cliOk(["run", "--config", NOTES], 0, { FIXED: "1" });
  const rep = latestReport(NOTES_OUT);
  const record = readJson(join(NOTES_OUT, "runs", rep.runs[0].runId, "record.json"));

  const drew = record.steps.filter((s) => s.action.kind === "draw");
  assert(drew.length === 1, `expected one draw step, got ${drew.length}`);
  assert(drew[0].result.ok === true, `the draw failed: ${JSON.stringify(drew[0].result)}`);
  assert(
    drew[0].target?.role === "canvas",
    `the pad should resolve as role canvas, got ${JSON.stringify(drew[0].target)}`,
  );
  const stored = record.evaluation.checkResults.find((c) => c.check.area === "local");
  assert(stored?.passed === true, "the note must still persist on the fixed build");
  assert(/"signed":true/.test(stored.actual), `the signature never reached storage: ${stored.actual}`);
  return "pad perceived, inked, and the signature persisted";
});

check("reading a database that does not exist says so, and does not create it", () => {
  // indexedDB.open(name) CREATES the database when it is absent, at version 1
  // with no stores — and the app's own open(name, 1) would then skip its
  // upgrade and never build its stores. Looking would have broken the app, so
  // an unlisted database is never opened.
  // The config has to live beside the example, because `command: node
  // server.js` and the fixture path both resolve from the config's directory.
  const base = readFileSync(join(ROOT, NOTES), "utf8");
  const missing = base.replace("database: fieldnotes", "database: no_such_database");
  assert(missing !== base, "test did not manage to point at a missing database");
  const cfgPath = join(ROOT, "examples/storage-app/appbacktest.missingdb.yaml");
  writeFileSync(cfgPath, missing);
  try {
    const r = cli(["run", "--config", cfgPath]);
    assert(r.code !== 0, "a check against a missing database must not pass");
    assert(/does not exist/i.test(r.out), `no explanation given:
${r.out.slice(-400)}`);
    // And the app still works afterwards: had the read created an empty
    // version-1 database, the next run's own upgrade would be skipped and its
    // attachment write would fail.
    cliOk(["run", "--config", NOTES], 0, { FIXED: "1" });
    return "errored with the reason, app unharmed";
  } finally {
    rmSync(cfgPath, { force: true });
  }
});

// ---------------------------------------------------------------------------
group("Invariants — rules nobody wrote into the scenario");

check("an invariant catches an authorization leak the scenario never asked about", () => {
  // The checkout scenario is about placing an order. Nobody writing it would
  // think to ask whether /api/orders honours a stranger's ?owner= — which is
  // exactly why that class of bug survives in real applications. The invariant
  // asks on every run of every scenario, including the ones added later.
  const r = cli(["run", "--config", LEDGER], LEDGER_ENV);
  assert(r.code === 1, `expected 1 failed run, got exit ${r.code}`);
  const rep = latestReport(LEDGER_OUT);
  const record = readJson(join(LEDGER_OUT, "runs", rep.runs[0].runId, "record.json"));
  const broken = record.evaluation.checkResults.find((c) => c.invariant);
  assert(broken, "the invariant result was not recorded");
  assert(broken.passed === false, "the invariant must fail on the vulnerable build");
  assert(
    /GLOBEX-7781/.test(broken.actual),
    `the leak should show the other customer's order, got ${broken.actual}`,
  );
  // Reported as the RULE, not as a check shape — that is the whole difference
  // between a finding somebody can act on and a line of evidence.
  assert(/another customer/.test(broken.invariant), "the rule's name must survive into the record");
  assert(/INVARIANT BROKEN/.test(r.out), "the terminal must name it as a broken rule");
  return "?owner=globex handed over another customer's order";
});

check("the invariant passes once the endpoint stops trusting the parameter", () => {
  cliOk(["run", "--config", LEDGER], 0, { ...LEDGER_ENV, FIXED: "1" });
  const rep = latestReport(LEDGER_OUT);
  assert(rep.totals.passed === 1 && rep.totals.failed === 0, "fixed build must pass");
  return "a caller only ever sees their own";
});

check("an invariant is applied to every scenario, not just the one that failed", () => {
  // The point of the feature: a rule written once gets asked on the flows
  // nobody pointed it at. Two scenarios, one invariant, two invariant results.
  const base = readFileSync(join(ROOT, LEDGER), "utf8");
  const second = [
    "  browse_only:",
    "    persona: hurried_buyer",
    '    goal: "Look at the orders page and do not place anything."',
    "    checks:",
    '      - { type: url, contains: "localhost" }',
    "",
  ].join("\n");
  // Anchored on the invariants block, which sits between the scenarios map and
  // the top-level keys. Replacing the top-level "runs: 1" instead put the new
  // scenario outside the scenarios map, where YAML silently ignored it.
  const twoScenarios = base.replace(
    /^# A rule about the whole application/m,
    `${second}# A rule about the whole application`,
  );
  assert(twoScenarios !== base, "failed to inject a second scenario");
  const cfgPath = join(ROOT, "examples/ledger-app/appbacktest.twoscenarios.yaml");
  writeFileSync(cfgPath, twoScenarios);
  try {
    cli(["run", "--config", cfgPath], { ...LEDGER_ENV, FIXED: "1" });
    const rep = latestReport(LEDGER_OUT);
    assert(rep.runs.length === 2, `expected 2 runs, got ${rep.runs.length}`);
    for (const run of rep.runs) {
      const rec = readJson(join(LEDGER_OUT, "runs", run.runId, "record.json"));
      const inv = rec.evaluation.checkResults.filter((c) => c.invariant);
      assert(inv.length === 1, `${run.scenarioKey} did not get the invariant`);
    }
    return "both scenarios were asked the same question";
  } finally {
    rmSync(cfgPath, { force: true });
  }
});

check("a scenario can ask for more probes than the rest", () => {
  const base = readFileSync(join(ROOT, LEDGER), "utf8");
  const more = base.replace(/^    persona: hurried_buyer$/m, "    persona: hurried_buyer\n    runs: 3");
  assert(more !== base, "failed to inject per-scenario runs");
  const cfgPath = join(ROOT, "examples/ledger-app/appbacktest.threeruns.yaml");
  writeFileSync(cfgPath, more);
  try {
    cli(["run", "--config", cfgPath], { ...LEDGER_ENV, FIXED: "1" });
    const rep = latestReport(LEDGER_OUT);
    assert(rep.runs.length === 3, `expected 3 runs from the scenario override, got ${rep.runs.length}`);
    return "3 probes from one scenario, top-level runs still 1";
  } finally {
    rmSync(cfgPath, { force: true });
  }
});


// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log(`\n${"─".repeat(64)}`);
console.log(`\x1b[1mFeature verification\x1b[0m  ${passed}/${results.length} passed`);
if (failed.length > 0) {
  console.log(`\x1b[31m${failed.length} FAILED:\x1b[0m`);
  for (const f of failed) console.log(`  · ${f.group} → ${f.name}`);
}
console.log("─".repeat(64));
process.exit(failed.length > 0 ? 1 : 0);
