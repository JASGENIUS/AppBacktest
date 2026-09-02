/**
 * The oracle for apps that keep their state on the device.
 *
 * An app storing everything in localStorage or IndexedDB has no endpoint and
 * no database to ask, so every other independent check is unavailable and the
 * assertions fall back to the DOM -- which is the surface most likely to be
 * lying. A `storage` check reads the browser's own store directly.
 *
 * Unlike `db`, the user supplies no code here, only names. There is nothing to
 * gate because there is no statement to gate: the read is read-only by
 * construction rather than by promise.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BrowserDriver, CheckConfig, Perception, StorageRead } from "../src/core/types";
import { runChecks } from "../src/evaluators/index";
import { loadConfig } from "../src/core/config";

const FAST = { settleMs: 0, pollMs: 1 };

type StorageStub = (req: StorageRead) => { found: boolean; value: unknown };

function makeDriver(readStorage: StorageStub, overrides: Partial<BrowserDriver> = {}): BrowserDriver {
  const perception: Perception = {
    url: "http://app.local/",
    title: "App",
    textDigest: "",
    elements: [],
  };
  return {
    start: async () => {},
    perceive: async () => perception,
    describeRef: () => undefined,
    resolveLocator: async () => undefined,
    act: async () => ({ ok: true, urlAfter: "http://app.local/", perturbations: [] }),
    screenshot: async () => {},
    drainIncidents: () => ({
      consoleDelta: [],
      networkDelta: [],
      transientMessages: [],
      transientEvents: [],
      dialogs: [],
      tabSwitched: false,
    }),
    drainChaos: () => [],
    visibleText: async () => "",
    currentUrl: () => "http://app.local/",
    contextGet: async () => ({ status: 200, body: "{}" }),
    readStorage: async (req) => readStorage(req),
    close: async () => {},
    ...overrides,
  };
}

const one = async (check: CheckConfig, driver: BrowserDriver) =>
  (await runChecks([check], driver, "http://app.local", FAST))[0]!;

// ---------------------------------------------------------------------------
// localStorage / sessionStorage
// ---------------------------------------------------------------------------

describe("storage check: local and session", () => {
  it("exists passes when the key is present", async () => {
    const driver = makeDriver(() => ({ found: true, value: "anything" }));
    const r = await one({ type: "storage", area: "local", key: "pods", exists: true }, driver);
    expect(r.passed).toBe(true);
    expect(r.errored).toBe(false);
  });

  it("exists:false fails when the app left the key behind", async () => {
    const driver = makeDriver(() => ({ found: true, value: "{}" }));
    const r = await one({ type: "storage", area: "local", key: "draft", exists: false }, driver);
    expect(r.passed).toBe(false);
    expect(r.errored).toBe(false);
    expect(r.detail).toContain("draft");
  });

  it("reads the area the check asked for", async () => {
    const seen: StorageRead[] = [];
    const driver = makeDriver((req) => {
      seen.push(req);
      return { found: true, value: "x" };
    });
    await one({ type: "storage", area: "session", key: "token", exists: true }, driver);
    expect(seen[0]).toEqual({ area: "session", key: "token" });
  });

  it("equals compares against the raw string when the value is not JSON", async () => {
    const driver = makeDriver(() => ({ found: true, value: "delivered" }));
    const r = await one({ type: "storage", area: "local", key: "status", equals: "delivered" }, driver);
    expect(r.passed).toBe(true);
  });

  it("equals compares against the parsed value when the value is JSON", async () => {
    const driver = makeDriver(() => ({ found: true, value: "3" }));
    const r = await one({ type: "storage", area: "local", key: "count", equals: 3 }, driver);
    expect(r.passed).toBe(true);
  });

  it("path walks into stored JSON", async () => {
    const driver = makeDriver(() => ({
      found: true,
      value: JSON.stringify({ pods: [{ id: "WF-1", status: "delivered" }] }),
    }));
    const r = await one(
      { type: "storage", area: "local", key: "wayfield", path: "pods.0.status", equals: "delivered" },
      driver,
    );
    expect(r.passed).toBe(true);
  });

  it("count asserts array length at path -- the duplicate-write case", async () => {
    const driver = makeDriver(() => ({
      found: true,
      value: JSON.stringify({ pods: [{ id: "WF-1" }, { id: "WF-1" }] }),
    }));
    const r = await one({ type: "storage", area: "local", key: "wayfield", path: "pods", count: 1 }, driver);
    expect(r.passed).toBe(false);
    expect(r.errored).toBe(false);
    expect(r.detail).toContain("got 2");
  });

  it("a missing key is an assertion failure, not an error -- the app never stored it", async () => {
    const driver = makeDriver(() => ({ found: false, value: undefined }));
    const r = await one({ type: "storage", area: "local", key: "pods", count: 1 }, driver);
    expect(r.passed).toBe(false);
    expect(r.errored).toBe(false);
    expect(r.detail).toContain("not set");
  });

  it("errors when path is asked for and the value is not JSON", async () => {
    const driver = makeDriver(() => ({ found: true, value: "not json at all" }));
    const r = await one({ type: "storage", area: "local", key: "pods", path: "a.b", equals: 1 }, driver);
    expect(r.errored).toBe(true);
    expect(r.detail).toContain("JSON");
  });

  it("errors when count is asked for and the value is not an array", async () => {
    const driver = makeDriver(() => ({ found: true, value: JSON.stringify({ pods: 4 }) }));
    const r = await one({ type: "storage", area: "local", key: "w", path: "pods", count: 4 }, driver);
    expect(r.errored).toBe(true);
    expect(r.detail).toContain("array");
  });

  it("errors when the page cannot be read at all", async () => {
    const driver = makeDriver(() => {
      throw new Error("SecurityError: storage is not available");
    });
    const r = await one({ type: "storage", area: "local", key: "pods", exists: true }, driver);
    expect(r.errored).toBe(true);
    expect(r.detail).toContain("SecurityError");
  });

  it("polls a failing storage check, so a late write still passes", async () => {
    let reads = 0;
    const driver = makeDriver(() => {
      reads += 1;
      return reads < 3 ? { found: false, value: undefined } : { found: true, value: "1" };
    });
    const r = await one({ type: "storage", area: "local", key: "pods", equals: 1 }, driver);
    expect(r.passed).toBe(true);
    expect(r.attempts).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// IndexedDB
// ---------------------------------------------------------------------------

describe("storage check: indexeddb", () => {
  it("count asserts the number of records in a store", async () => {
    const seen: StorageRead[] = [];
    const driver = makeDriver((req) => {
      seen.push(req);
      return { found: true, value: [{ id: 1 }, { id: 2 }] };
    });
    const r = await one(
      { type: "storage", area: "indexeddb", database: "wayfield", store: "pods", count: 2 },
      driver,
    );
    expect(r.passed).toBe(true);
    expect(seen[0]).toEqual({ area: "indexeddb", database: "wayfield", store: "pods" });
  });

  it("a record fetched by key is compared without JSON parsing", async () => {
    const driver = makeDriver(() => ({ found: true, value: { id: "WF-1", status: "delivered" } }));
    const r = await one(
      {
        type: "storage",
        area: "indexeddb",
        database: "wayfield",
        store: "pods",
        key: "WF-1",
        path: "status",
        equals: "delivered",
      },
      driver,
    );
    expect(r.passed).toBe(true);
  });

  it("errors when the store does not exist", async () => {
    const driver = makeDriver(() => {
      throw new Error('object store "pods" not found in database "wayfield"');
    });
    const r = await one(
      { type: "storage", area: "indexeddb", database: "wayfield", store: "pods", count: 0 },
      driver,
    );
    expect(r.errored).toBe(true);
    expect(r.detail).toContain("not found");
  });
});

// ---------------------------------------------------------------------------
// Config -- rejected before a browser launches, same as db
// ---------------------------------------------------------------------------

describe("storage check config", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  function withCheck(check: string): string {
    const dir = mkdtempSync(join(tmpdir(), "abt-storage-"));
    dirs.push(dir);
    const path = join(dir, "appbacktest.yaml");
    writeFileSync(
      path,
      [
        'app: { name: A, url: "http://localhost:1" }',
        "provider: { type: fixture, path: ./f.json }",
        "personas:",
        "  p: { patience: low }",
        "scenarios:",
        "  s:",
        "    persona: p",
        '    goal: "do the thing"',
        "    checks:",
        `      - ${check}`,
        "",
      ].join("\n"),
    );
    return path;
  }

  it("rejects local without a key", () => {
    expect(() => loadConfig(withCheck("{ type: storage, area: local, exists: true }"))).toThrow(/key/i);
  });

  it("rejects indexeddb without database and store", () => {
    expect(() => loadConfig(withCheck("{ type: storage, area: indexeddb, count: 1 }"))).toThrow(
      /database.*store|store.*database/i,
    );
  });

  it("rejects database and store on a local check", () => {
    expect(() =>
      loadConfig(withCheck("{ type: storage, area: local, key: k, store: pods, exists: true }")),
    ).toThrow(/indexeddb/i);
  });

  it("rejects a check with no assertion at all", () => {
    expect(() => loadConfig(withCheck("{ type: storage, area: local, key: k }"))).toThrow(
      /count, equals, exists/,
    );
  });

  it("accepts a well-formed local check", () => {
    const cfg = loadConfig(withCheck("{ type: storage, area: local, key: wayfield, path: pods, count: 1 }"));
    expect(cfg.scenarios.s!.checks[0]).toMatchObject({ type: "storage", area: "local" });
  });
});
