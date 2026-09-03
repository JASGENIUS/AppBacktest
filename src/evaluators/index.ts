import type {
  AgentBelief,
  BrowserDriver,
  CheckConfig,
  CheckResult,
  Evaluation,
  FailureKind,
  InvariantConfig,
  Observation,
  RunEnding,
  StorageRead,
  StorageReadResult,
  TextCheck,
} from "../core/types";
import { getPath } from "./jsonpath";
import type { DbHandle, DbRow } from "../db";

/** Stringified `actual` values are truncated to this many characters (with "…"). */
const ACTUAL_MAX_CHARS = 300;

/** Poll re-evaluations of a failing (not errored) check, after the initial attempt. */
const MAX_POLLS = 8;

export interface RunChecksOptions {
  /**
   * Delay before the first evaluation. Cheap settle: the driver exposes no
   * waitForLoadState, so a fixed pause stands in for networkidle. Default 400.
   */
  settleMs?: number;
  /** Interval between polls of a failing check. Default 500 (8 polls ≈ 4s). */
  pollMs?: number;
  /** Open read-only database handle, when the config declares one. */
  db?: DbHandle;
  /** Every toast/aria-live message captured during the run (for `transient` checks). */
  transients?: string[];
  /**
   * Always-on rules, evaluated after the scenario's own checks and tagged with
   * the rule's name so a violation reports as the rule rather than as a check
   * shape.
   */
  invariants?: InvariantConfig[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Whitespace-collapsed, lowercased — the normalization for all text matching. */
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

// Local stable stringify (sorted object keys) — deep-equality via string
// compare. Module-private on purpose: core/hash is a separate module and
// evaluators only need this one behavior.
function stableStringify(v: unknown): string {
  const s = JSON.stringify(v, (_key, val: unknown) =>
    val !== null && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, (val as Record<string, unknown>)[k]]),
        )
      : val,
  );
  return s === undefined ? "undefined" : s;
}

function truncActual(v: unknown): string {
  const s = stableStringify(v);
  return s.length <= ACTUAL_MAX_CHARS ? s : s.slice(0, ACTUAL_MAX_CHARS - 1) + "…";
}

// Local URL resolution ("/api/x" + base → absolute). Module-private for the
// same reason as stableStringify.
function resolveCheckUrl(base: string, maybeRelative: string): string {
  if (/^https?:\/\//i.test(maybeRelative)) return maybeRelative;
  try {
    return new URL(maybeRelative, base).toString();
  } catch (err) {
    throw new Error(
      `cannot resolve check url ${JSON.stringify(maybeRelative)} against app url ${JSON.stringify(base)}: ${(err as Error).message}`,
    );
  }
}

/**
 * v0.1 limitation: page checks always run on the page the agent ended on.
 * When check.at names a different page, we still evaluate but say so.
 */
function atNote(at: string | undefined, driver: BrowserDriver): string | undefined {
  if (!at) return undefined;
  const url = driver.currentUrl();
  if (url.includes(at)) return undefined;
  return `note: agent ended on ${url}, check.at=${at} — page checks run on the final page in v0.1`;
}

function joinDetail(...parts: Array<string | undefined>): string | undefined {
  const joined = parts.filter((p): p is string => Boolean(p)).join("; ");
  return joined === "" ? undefined : joined;
}

function evalUrl(
  check: Extract<CheckConfig, { type: "url" }>,
  driver: BrowserDriver,
): CheckResult {
  const url = driver.currentUrl();
  const passed = url.includes(check.contains);
  return {
    check,
    passed,
    errored: false,
    actual: url,
    detail: passed ? undefined : `url does not contain ${JSON.stringify(check.contains)}`,
  };
}

async function evalText(check: TextCheck, driver: BrowserDriver): Promise<CheckResult> {
  const text = norm(await driver.visibleText());
  const found = text.includes(norm(check.contains));
  const passed = check.type === "text" ? found : !found;
  const failDetail = passed
    ? undefined
    : check.type === "text"
      ? `text ${JSON.stringify(check.contains)} not found on page`
      : `text ${JSON.stringify(check.contains)} unexpectedly present`;
  return {
    check,
    passed,
    errored: false,
    detail: joinDetail(failDetail, atNote(check.at, driver)),
  };
}

async function evalElement(
  check: Extract<CheckConfig, { type: "element" | "no_element" }>,
  driver: BrowserDriver,
): Promise<CheckResult> {
  const perception = await driver.perceive();
  const wantName = norm(check.name);
  const matches = perception.elements.filter(
    (el) => el.role === check.role && norm(el.name).includes(wantName),
  );

  let passed: boolean;
  let failDetail: string | undefined;
  if (check.type === "element") {
    passed = matches.some((el) => !el.occluded);
    if (!passed) {
      failDetail =
        matches.length > 0
          ? `element found but occluded (${matches.length} match(es), all covered)`
          : `no ${check.role} matching ${JSON.stringify(check.name)} found`;
    }
  } else {
    passed = matches.length === 0;
    if (!passed) {
      failDetail = `found ${matches.length} ${check.role} element(s) matching ${JSON.stringify(check.name)}`;
    }
  }
  return {
    check,
    passed,
    errored: false,
    actual: matches.length,
    detail: joinDetail(failDetail, atNote(check.at, driver)),
  };
}

async function evalHttp(
  check: Extract<CheckConfig, { type: "http" }>,
  driver: BrowserDriver,
  appUrl: string,
): Promise<CheckResult> {
  const resolved = resolveCheckUrl(appUrl, check.url);
  let res: { status: number; body: string };
  try {
    res = await driver.contextGet(resolved);
  } catch (err) {
    return {
      check,
      passed: false,
      errored: true,
      detail: `GET ${resolved} failed: ${(err as Error).message}`,
    };
  }

  if (check.expectStatus !== undefined) {
    if (res.status !== check.expectStatus) {
      return {
        check,
        passed: false,
        errored: false,
        actual: res.status,
        detail: `expected status ${check.expectStatus}, got ${res.status}`,
      };
    }
  } else if (res.status < 200 || res.status >= 300) {
    // Without expectStatus a non-2xx means the check could not be evaluated.
    return { check, passed: false, errored: true, actual: res.status, detail: `HTTP ${res.status}` };
  }

  const hasBodyAssertion = check.count !== undefined || check.equals !== undefined;
  if (!hasBodyAssertion) {
    if (check.expectStatus !== undefined) {
      // Status was the whole assertion; body may not even be JSON.
      return { check, passed: true, errored: false, actual: res.status };
    }
    return {
      check,
      passed: false,
      errored: true,
      detail: "http check has no assertion field (need count, equals, or expectStatus)",
    };
  }

  let body: unknown;
  try {
    body = JSON.parse(res.body);
  } catch {
    return {
      check,
      passed: false,
      errored: true,
      detail: `GET ${resolved}: response is not valid JSON`,
    };
  }

  const value = check.path !== undefined ? getPath(body, check.path) : body;
  if (value === undefined) {
    return {
      check,
      passed: false,
      errored: true,
      detail: `path not found: ${JSON.stringify(check.path)} (body: ${truncActual(body)})`,
    };
  }

  const failures: string[] = [];
  if (check.count !== undefined) {
    if (!Array.isArray(value)) {
      return {
        check,
        passed: false,
        errored: true,
        actual: truncActual(value),
        detail: `count requires an array at path, got ${value === null ? "null" : typeof value}`,
      };
    }
    if (value.length !== check.count) {
      failures.push(`expected count ${check.count}, got ${value.length}`);
    }
  }
  if (check.equals !== undefined) {
    if (stableStringify(value) !== stableStringify(check.equals)) {
      failures.push(`expected ${truncActual(check.equals)}`);
    }
  }
  return {
    check,
    passed: failures.length === 0,
    errored: false,
    actual: truncActual(value),
    detail: joinDetail(...failures),
  };
}

/**
 * `transient` asserts against the RECORDED trace, not the live DOM: toasts
 * auto-dismiss, and an agent's think-time before done() routinely outlives
 * them — asserting "the user was shown X" against the final page would race.
 * Pure data, never polls, can't error.
 */
function evalTransient(
  check: Extract<CheckConfig, { type: "transient" }>,
  transients: string[],
): CheckResult {
  const wanted = norm(check.contains);
  const passed = transients.some((t) => norm(t).includes(wanted));
  return {
    check,
    passed,
    errored: false,
    actual: transients.slice(0, 10),
    ...(passed ? {} : { detail: `no transient message contained "${check.contains}"` }),
  };
}

/**
 * The independent oracle: ask the database, not the application.
 *
 * `count` asserts how many rows came back. `equals` compares the single value
 * when the result is one row of one column — which is what `select count(*)`
 * and `select status from …` return, and therefore what people write — and the
 * whole row array otherwise.
 */
async function evalDb(
  check: Extract<CheckConfig, { type: "db" }>,
  db: DbHandle | undefined,
): Promise<CheckResult> {
  if (!db) {
    return {
      check,
      passed: false,
      errored: true,
      detail:
        "a db check needs a database: add `database: { urlEnv: DATABASE_URL }` to appbacktest.yaml " +
        "and put the connection string in .env",
    };
  }

  let rows: DbRow[];
  try {
    rows = await db.query(check.query, check.params ?? []);
  } catch (err) {
    // Never surfaces the connection string: the message is the driver's, and
    // drivers report the failing statement, not the credential.
    return { check, passed: false, errored: true, detail: `query failed: ${(err as Error).message}` };
  }

  if (check.count !== undefined) {
    const passed = rows.length === check.count;
    return {
      check,
      passed,
      errored: false,
      actual: rows.length,
      ...(passed ? {} : { detail: `expected ${check.count} row(s), got ${rows.length}` }),
    };
  }

  const single = singleValue(rows);
  const actual = single === NOT_SINGLE ? rows : single;
  // Same comparison the http check uses, so the two never disagree about
  // what "equal" means.
  const passed = stableStringify(actual) === stableStringify(check.equals);
  return {
    check,
    passed,
    errored: false,
    actual,
    ...(passed
      ? {}
      : { detail: `expected ${JSON.stringify(check.equals)}, got ${JSON.stringify(actual)?.slice(0, 160)}` }),
  };
}

/**
 * The oracle for apps whose state never leaves the device.
 *
 * Weaker than `db` — the application writes this store, so an app that
 * persists the wrong thing and renders it back still agrees with itself — but
 * strictly stronger than reading the page, because it sees what was actually
 * persisted rather than what was drawn. For a localStorage/IndexedDB app it is
 * the only independent thing there is to ask.
 *
 * A missing key is an assertion FAILURE, not an error: "the app never stored
 * it" is a finding, not a broken harness. `errored` is kept for the cases
 * where the check genuinely could not be evaluated — the page refused the
 * read, or the value cannot be walked the way the check asked.
 */
async function evalStorage(
  check: Extract<CheckConfig, { type: "storage" }>,
  driver: BrowserDriver,
): Promise<CheckResult> {
  const where =
    check.area === "indexeddb"
      ? `${check.database}/${check.store}${check.key ? `[${check.key}]` : ""}`
      : `${check.area}Storage[${JSON.stringify(check.key)}]`;

  let read: StorageReadResult;
  try {
    read = await driver.readStorage(toStorageRead(check));
  } catch (err) {
    return { check, passed: false, errored: true, detail: `${where}: ${(err as Error).message}` };
  }

  // `exists` asserts presence alone and is the whole check when it is the
  // only assertion given.
  if (check.exists !== undefined) {
    const passed = read.found === check.exists;
    const other = check.count !== undefined || check.equals !== undefined;
    if (!passed || !other) {
      return {
        check,
        passed,
        errored: false,
        actual: read.found,
        ...(passed
          ? {}
          : { detail: check.exists ? `${where} is not set` : `${where} is set but should not be` }),
      };
    }
  }

  if (!read.found) {
    return { check, passed: false, errored: false, detail: `${where} is not set` };
  }

  // Web Storage hands back a string; IndexedDB hands back structured data
  // that must never be re-parsed. A string that parses is used as its parsed
  // value, so `equals: 3` and `equals: "delivered"` both mean what they look
  // like.
  let value: unknown;
  if (check.area === "indexeddb") {
    value = read.value;
  } else {
    const raw = String(read.value ?? "");
    try {
      value = JSON.parse(raw);
    } catch {
      if (check.path !== undefined) {
        return {
          check,
          passed: false,
          errored: true,
          actual: truncActual(raw),
          detail: `${where}: path ${JSON.stringify(check.path)} needs a JSON value, got a plain string`,
        };
      }
      value = raw;
    }
  }

  if (check.path !== undefined) {
    value = getPath(value, check.path);
    if (value === undefined) {
      return {
        check,
        passed: false,
        errored: true,
        detail: `${where}: path not found: ${JSON.stringify(check.path)}`,
      };
    }
  }

  const failures: string[] = [];
  if (check.count !== undefined) {
    if (!Array.isArray(value)) {
      return {
        check,
        passed: false,
        errored: true,
        actual: truncActual(value),
        detail: `${where}: count requires an array, got ${value === null ? "null" : typeof value}`,
      };
    }
    if (value.length !== check.count) failures.push(`expected count ${check.count}, got ${value.length}`);
  }
  if (check.equals !== undefined && stableStringify(value) !== stableStringify(check.equals)) {
    failures.push(`expected ${truncActual(check.equals)}`);
  }
  return {
    check,
    passed: failures.length === 0,
    errored: false,
    actual: truncActual(value),
    detail: joinDetail(...failures),
  };
}

/** Narrow the check's flat config shape into the driver's request union. */
function toStorageRead(check: Extract<CheckConfig, { type: "storage" }>): StorageRead {
  if (check.area === "indexeddb") {
    // Both are guaranteed by the config schema, which rejects the check at load.
    return {
      area: "indexeddb",
      database: check.database!,
      store: check.store!,
      ...(check.key !== undefined ? { key: check.key } : {}),
    };
  }
  return { area: check.area, key: check.key! };
}

/** Sentinel: the result was not a single scalar, so compare the rows instead. */
const NOT_SINGLE = Symbol("not-single");

function singleValue(rows: DbRow[]): unknown {
  if (rows.length !== 1) return NOT_SINGLE;
  const keys = Object.keys(rows[0]!);
  if (keys.length !== 1) return NOT_SINGLE;
  const v = rows[0]![keys[0]!];
  // sqlite and pg both hand back bigint for COUNT on some paths; a config
  // saying `equals: 1` should not fail against 1n.
  return typeof v === "bigint" ? Number(v) : v;
}

async function evaluateOnce(
  check: CheckConfig,
  driver: BrowserDriver,
  appUrl: string,
  transients: string[],
  db: DbHandle | undefined,
): Promise<CheckResult> {
  try {
    switch (check.type) {
      case "url":
        return evalUrl(check, driver);
      case "text":
      case "no_text":
        return await evalText(check, driver);
      case "transient":
        return evalTransient(check, transients);
      case "element":
      case "no_element":
        return await evalElement(check, driver);
      case "http":
        return await evalHttp(check, driver, appUrl);
      case "db":
        return await evalDb(check, db);
      case "storage":
        return await evalStorage(check, driver);
    }
  } catch (err) {
    return {
      check,
      passed: false,
      errored: true,
      detail: `check could not be evaluated: ${(err as Error).message}`,
    };
  }
}

/**
 * Run all checks against the driver's current state. Settles first
 * (default 400ms), then evaluates each check in order; a failing (not
 * errored) check is re-polled up to MAX_POLLS (8) times at pollMs (default
 * 500ms ≈ 4s total) until it passes or errors. `attempts` records total
 * evaluations (1 = passed immediately, max 1 + MAX_POLLS = 9).
 */
export async function runChecks(
  checks: CheckConfig[],
  driver: BrowserDriver,
  appUrl: string,
  opts: RunChecksOptions = {},
): Promise<CheckResult[]> {
  const settleMs = opts.settleMs ?? 400;
  const pollMs = opts.pollMs ?? 500;
  const transients = opts.transients ?? [];
  if (settleMs > 0) await sleep(settleMs);

  // Scenario checks first, then the always-on rules. Order is stable so a
  // recorded run and its replay line up index for index.
  const queue: Array<{ check: CheckConfig; invariant?: string }> = [
    ...checks.map((check) => ({ check })),
    ...(opts.invariants ?? []).map((inv) => ({ check: inv.check, invariant: inv.name })),
  ];

  const results: CheckResult[] = [];
  for (const { check, invariant } of queue) {
    let attempts = 1;
    let result = await evaluateOnce(check, driver, appUrl, transients, opts.db);
    // transient checks are pure trace data — re-polling cannot change them
    while (!result.passed && !result.errored && check.type !== "transient" && attempts <= MAX_POLLS) {
      await sleep(pollMs);
      result = await evaluateOnce(check, driver, appUrl, transients, opts.db);
      attempts += 1;
    }
    results.push({ ...result, attempts, ...(invariant !== undefined ? { invariant } : {}) });
  }
  return results;
}

/**
 * Merge check results, ending, belief and observations into the final
 * verdict. Failure precedence: setup_failed > technical > check_error >
 * assertion. The agent's belief is recorded but never decides the verdict.
 * (`fatalError` is carried by the caller into the record; the verdict only
 * needs `ending === "fatal"`.)
 */
export function evaluate(args: {
  checkResults: CheckResult[];
  ending: RunEnding;
  belief: AgentBelief | null;
  observations: Observation[];
  setupFailed: boolean;
  fatalError?: string;
}): Evaluation {
  const { checkResults, ending, belief, observations, setupFailed } = args;

  let verdict: Evaluation["verdict"];
  let failureKind: FailureKind | undefined;
  if (setupFailed) {
    verdict = "SETUP_FAILED";
    failureKind = "setup_failed";
  } else if (ending === "fatal") {
    verdict = "FAIL";
    failureKind = "technical";
  } else if (checkResults.some((r) => r.errored)) {
    verdict = "FAIL";
    failureKind = "check_error";
  } else if (checkResults.some((r) => !r.passed)) {
    verdict = "FAIL";
    failureKind = "assertion";
  } else {
    verdict = "PASS";
  }

  return {
    verdict,
    ...(failureKind !== undefined ? { failureKind } : {}),
    ending,
    checkResults,
    agentBelief: belief,
    // Only a CLEAN assertion failure against a confident belief is a discrepancy.
    discrepancy: failureKind === "assertion" && belief?.outcome === "success",
    // Agent thought it failed / was unsure but the app actually worked.
    // A green run where the probe never actually finished is not a
    // pass worth trusting — it usually means the checks are too weak to be
    // measuring the workflow at all. `max_steps` leaves belief null, so it
    // has to be named explicitly or it slips through as a clean PASS.
    reverseDiscrepancy:
      verdict === "PASS" &&
      ((belief !== null && belief.outcome !== "success") || ending === "max_steps"),
    passedWithObservations:
      verdict === "PASS" && observations.some((o) => o.severity === "error"),
  };
}
