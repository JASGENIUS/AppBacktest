/**
 * Project detection (spec §4) and goal inference (spec §6).
 *
 * The thing worth testing is not "does it find Next.js" — it is that every
 * guess is either right or visibly labelled as a guess. A silently wrong port
 * costs a run that tested nothing, so the notes are asserted as hard as the
 * values are.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectProject, suggestScenarios } from "../src/cli/detect";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "abt-detect-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const pkg = (o: unknown) => JSON.stringify(o);

describe("detectProject", () => {
  it("names the framework from the dependency that identifies it", () => {
    const root = project({ "package.json": pkg({ dependencies: { next: "15.0.0" } }) });
    expect(detectProject(root).framework).toBe("Next.js");
  });

  it("finds the framework in devDependencies too", () => {
    const root = project({ "package.json": pkg({ devDependencies: { vite: "5.0.0" } }) });
    expect(detectProject(root).framework).toBe("Vite");
  });

  it("prefers a port written into the script over the framework default", () => {
    // Somebody who typed --port meant it. A default that silently wins here
    // produces a config that points at nothing.
    const root = project({
      "package.json": pkg({
        dependencies: { next: "15.0.0" },
        scripts: { dev: "next dev --port 4200" },
      }),
    });
    const got = detectProject(root);
    expect(got.port).toBe(4200);
    expect(got.notes.join(" ")).toMatch(/read from the script itself/);
  });

  it("labels a framework default as a default, so it reads as a guess", () => {
    const root = project({
      "package.json": pkg({ dependencies: { astro: "4" }, scripts: { dev: "astro dev" } }),
    });
    const got = detectProject(root);
    expect(got.port).toBe(4321);
    expect(got.notes.join(" ")).toMatch(/default — verify it/);
  });

  it("picks the dev script ahead of start", () => {
    const root = project({
      "package.json": pkg({
        dependencies: { next: "15" },
        scripts: { start: "next start", dev: "next dev" },
      }),
    });
    expect(detectProject(root).command).toBe("npm run dev");
  });

  it("collapses Next.js route groups, which are not URL segments", () => {
    const root = project({
      "package.json": pkg({ dependencies: { next: "15" } }),
      "app/page.tsx": "",
      "app/(marketing)/about/page.tsx": "",
      "app/pricing/page.tsx": "",
    });
    const routes = detectProject(root).routes;
    expect(routes).toContain("/about");
    expect(routes).not.toContain("/(marketing)/about");
  });

  it("normalises dynamic segments to :id", () => {
    const root = project({
      "package.json": pkg({ dependencies: { next: "15" } }),
      "app/posts/[slug]/page.tsx": "",
    });
    expect(detectProject(root).routes).toContain("/posts/:id");
  });

  it("skips api directories — a probe drives a UI, not an endpoint", () => {
    const root = project({
      "package.json": pkg({ dependencies: { next: "15" } }),
      "app/api/health/route.ts": "",
      "app/page.tsx": "",
    });
    expect(detectProject(root).routes).toEqual(["/"]);
  });

  it("does not swallow a route whose name merely starts with a skipped word", () => {
    // /outreach is not /out, and /buildings is not /build.
    const root = project({
      "package.json": pkg({ dependencies: { next: "15" } }),
      "app/outreach/page.tsx": "",
      "app/_components/page.tsx": "",
    });
    const routes = detectProject(root).routes;
    expect(routes).toContain("/outreach");
    expect(routes).not.toContain("/_components");
  });

  it("says so plainly when there is no package.json to read", () => {
    const root = project({ "README.md": "" });
    const got = detectProject(root);
    expect(got.framework).toBeUndefined();
    expect(got.notes.join(" ")).toMatch(/no package.json/);
  });

  it("survives an unparseable package.json without inventing anything", () => {
    const root = project({ "package.json": "{ not json" });
    const got = detectProject(root);
    expect(got.framework).toBeUndefined();
    expect(got.port).toBeUndefined();
    expect(got.notes.join(" ")).toMatch(/could not be parsed/);
  });
});

describe("suggestScenarios", () => {
  it("turns a recognised route into a goal phrased as intent, not as clicks", () => {
    const [s] = suggestScenarios({ routes: ["/pricing"], notes: [] });
    expect(s!.key).toBe("find_pricing");
    expect(s!.goal).not.toMatch(/click|button|nav bar/i);
  });

  it("does not emit the same scenario twice for two matching routes", () => {
    const out = suggestScenarios({ routes: ["/login", "/auth/sign-in"], notes: [] });
    expect(out.filter((s) => s.key === "sign_in")).toHaveLength(1);
  });

  it("falls back to one open-ended goal when no route is recognisable", () => {
    const out = suggestScenarios({ routes: ["/xyzzy"], notes: [] });
    expect(out).toHaveLength(1);
    expect(out[0]!.key).toBe("explore");
  });

  it("suggests nothing at all when no routes were found", () => {
    // An Express API has no file-based routes; a fabricated goal there would be
    // a guess about an app nobody looked at.
    expect(suggestScenarios({ routes: [], notes: [] })).toEqual([]);
  });

  it("caps the list, because a config nobody reads is not a starting point", () => {
    const routes = ["/login", "/signup", "/pricing", "/cart", "/settings", "/search", "/contact"];
    expect(suggestScenarios({ routes, notes: [] }).length).toBeLessThanOrEqual(4);
  });
});
