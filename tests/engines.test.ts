/**
 * Firefox and WebKit, actually launched.
 *
 * A second engine is easy to add to a config and easy to get wrong in the
 * driver, because the parts of this tool that reach into the page are written
 * against browser APIs with genuinely different support: `indexedDB.databases()`
 * does not exist in Firefox, `getImageData` is subject to different tainting
 * rules, and pointer-event synthesis differs. So this launches all three for
 * real and asserts the load-bearing behaviours in each.
 *
 * It is skipped rather than failed when an engine is not downloaded, because
 * `executablePath()` returns a path whether or not the browser is there and a
 * missing download is an environment problem, not a defect.
 */
import { createServer } from "node:http";
import type { Server } from "node:http";
import { existsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as playwright from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDriver } from "../src/browser/driver";
import type { BrowserEngine } from "../src/core/types";

const PAGE = `<!doctype html><html><head><title>Engines</title></head><body>
  <main>
    <a href="/other">Load #38419 details</a>
    <label for="notes">Delivery notes</label><input id="notes" type="text">
    <button id="go" onclick="document.getElementById('out').textContent='clicked'">Confirm</button>
    <span id="out">idle</span>
    <div id="closed-host"></div>
    <p id="ua"></p>
  </main>
  <script>
    document.getElementById('closed-host').attachShadow({mode:'closed'})
      .innerHTML = '<button>Sealed action</button>';
    localStorage.setItem('engine-probe', JSON.stringify({ ok: 1 }));
    document.getElementById('ua').textContent = 'UA=' + navigator.userAgent;
    // Every current engine has indexedDB.databases(), so the primary guard is
    // never exercised on its fallback. ?nodatabases removes it, which is what
    // an older browser looks like — the guarantee has to survive that.
    if (location.search.indexOf('nodatabases') !== -1) {
      delete IDBFactory.prototype.databases;
    }
  </script>
</body></html>`;

let server: Server;
let baseUrl: string;
let workDir: string;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  workDir = mkdtempSync(join(tmpdir(), "abt-engines-"));
});

afterAll(() => {
  server?.close();
  rmSync(workDir, { recursive: true, force: true });
});

/** executablePath() answers even when nothing was downloaded — check the file. */
function installed(engine: BrowserEngine): boolean {
  try {
    return existsSync(playwright[engine].executablePath());
  } catch {
    return false;
  }
}

const ENGINES: BrowserEngine[] = ["chromium", "firefox", "webkit"];

describe.each(ENGINES)("engine: %s", (engine) => {
  const run = installed(engine) ? it : it.skip;

  run(
    "perceives, clicks and reads storage",
    async () => {
      const driver = createDriver({
        appUrl: baseUrl,
        headless: true,
        device: "desktop",
        actionTimeoutMs: 15000,
        workDir: join(workDir, engine),
        uploadSizeKB: 10,
        uploadSeed: engine,
        engine,
      });
      await driver.start();
      try {
        // Prove the engine that launched is the one that was asked for.
        // Without this the whole suite passes on Chromium three times over,
        // which is the exact shape of a check that cannot fail.
        const ua = await driver.visibleText();
        const expected: Record<BrowserEngine, RegExp> = {
          chromium: /Chrome\//,
          firefox: /Firefox\//,
          webkit: /Version\/|AppleWebKit\//,
        };
        expect(ua, `${engine} reported: ${ua.slice(0, 200)}`).toMatch(expected[engine]);
        if (engine !== "chromium") expect(ua).not.toMatch(/Chrome\//);

        const p = await driver.perceive();
        const names = p.elements.map((e) => `${e.role}|${e.name}`);
        expect(names).toContain("link|Load #38419 details");
        expect(names).toContain("textbox|Delivery notes");
        // The shadow-root override has to work on every engine, not just the
        // one it was written against.
        expect(names).toContain("button|Sealed action");

        const btn = p.elements.find((e) => e.name === "Confirm")!;
        const outcome = await driver.act(
          { kind: "click", ref: btn.ref },
          { persona: { maxSteps: 5, doubleClickChance: 0 } as never, rng: { chance: () => false } as never },
        );
        expect(outcome.ok).toBe(true);
        expect(await driver.visibleText()).toContain("clicked");

        const read = await driver.readStorage({ area: "local", key: "engine-probe" });
        expect(read.found).toBe(true);
        expect(JSON.parse(String(read.value))).toEqual({ ok: 1 });
      } finally {
        await driver.close();
      }
    },
    120_000,
  );

  run(
    "reading a database that does not exist errors, and does not create it",
    async () => {
      // The guarantee: looking must not change what is being looked at.
      // indexedDB.open(name) CREATES the database when it is absent, at version
      // 1 with no object stores — and the app's own open(name, 1) would then
      // match that version, skip onupgradeneeded, and never build its stores.
      //
      // This has to hold on every engine. Firefox has no indexedDB.databases(),
      // so a guard written against that API silently stops guarding here.
      const driver = createDriver({
        appUrl: baseUrl,
        headless: true,
        device: "desktop",
        actionTimeoutMs: 15000,
        workDir: join(workDir, `${engine}-idb`),
        uploadSizeKB: 10,
        uploadSeed: engine,
        engine,
      });
      await driver.start();
      try {
        const req = { area: "indexeddb", database: "never_created", store: "things" } as const;
        await expect(driver.readStorage(req)).rejects.toThrow(/does not exist/i);

        // The proof, using nothing but the public surface: ask again. A read
        // that created the database on the way past would find it present the
        // second time and fail differently — "object store not found" instead
        // of "does not exist".
        await expect(
          driver.readStorage(req),
          "the read created the database it was only meant to look at",
        ).rejects.toThrow(/does not exist/i);
      } finally {
        await driver.close();
      }
    },
    120_000,
  );

  run(
    "still refuses to create it when indexedDB.databases() is unavailable",
    async () => {
      // The fallback path. Every current engine ships databases(), so without
      // taking it away the fallback is never executed and its correctness is
      // an assumption rather than a fact.
      const driver = createDriver({
        appUrl: `${baseUrl}/?nodatabases`,
        headless: true,
        device: "desktop",
        actionTimeoutMs: 15000,
        workDir: join(workDir, `${engine}-nodb`),
        uploadSizeKB: 10,
        uploadSeed: engine,
        engine,
      });
      await driver.start();
      try {
        const req = { area: "indexeddb", database: "also_never_created", store: "things" } as const;
        await expect(driver.readStorage(req)).rejects.toThrow(/does not exist/i);
        await expect(
          driver.readStorage(req),
          "the fallback created the database it was only meant to look at",
        ).rejects.toThrow(/does not exist/i);
      } finally {
        await driver.close();
      }
    },
    120_000,
  );
});
