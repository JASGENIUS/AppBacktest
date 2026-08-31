/**
 * Project detection (spec §4 and §6).
 *
 * `init` used to hand you a template full of placeholders you had to look up:
 * which port, which start command, which routes exist. All of that is sitting
 * in the repository already, so reading it is strictly better than asking.
 *
 * Everything here is a *suggestion written into a config you then edit*. It is
 * never applied silently, and the generated file says which parts were guessed
 * — a wrong guess you can see costs a moment, and a wrong guess you cannot see
 * costs a run that tested nothing.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface DetectedProject {
  framework?: string;
  /** Best guess at the dev-server command, from package.json scripts. */
  command?: string;
  /** Best guess at the port that command will listen on. */
  port?: number;
  /** Route paths found in the source tree. */
  routes: string[];
  /** Plain-English notes about what was inferred and how confident it is. */
  notes: string[];
}

interface FrameworkRule {
  name: string;
  /** Dependency names that identify it. */
  deps: string[];
  defaultPort: number;
  /** Where file-based routes live, in preference order. */
  routeDirs?: string[];
}

const FRAMEWORKS: FrameworkRule[] = [
  { name: "Next.js", deps: ["next"], defaultPort: 3000, routeDirs: ["app", "src/app", "pages", "src/pages"] },
  { name: "Nuxt", deps: ["nuxt"], defaultPort: 3000, routeDirs: ["pages", "src/pages"] },
  { name: "SvelteKit", deps: ["@sveltejs/kit"], defaultPort: 5173, routeDirs: ["src/routes"] },
  { name: "Remix", deps: ["@remix-run/react"], defaultPort: 3000, routeDirs: ["app/routes"] },
  { name: "Astro", deps: ["astro"], defaultPort: 4321, routeDirs: ["src/pages"] },
  { name: "Vite", deps: ["vite"], defaultPort: 5173 },
  { name: "Angular", deps: ["@angular/core"], defaultPort: 4200 },
  { name: "Create React App", deps: ["react-scripts"], defaultPort: 3000 },
  { name: "Express", deps: ["express"], defaultPort: 3000 },
];

/** Scripts that plausibly start a dev server, best first. */
const DEV_SCRIPTS = ["dev", "start:dev", "serve", "start"];

export function detectProject(root: string): DetectedProject {
  const out: DetectedProject = { routes: [], notes: [] };

  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) {
    out.notes.push("no package.json here — app.url and app.command need filling in by hand");
    return out;
  }

  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    out.notes.push("package.json could not be parsed — nothing was inferred from it");
    return out;
  }

  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const framework = FRAMEWORKS.find((f) => f.deps.some((d) => d in deps));
  if (framework) {
    out.framework = framework.name;
    out.notes.push(`${framework.name} detected from package.json`);
  }

  const scripts = pkg.scripts ?? {};
  const scriptName = DEV_SCRIPTS.find((s) => s in scripts);
  if (scriptName) {
    out.command = `npm run ${scriptName}`;
    out.notes.push(`"${scriptName}" looks like the dev server script`);

    // A port written into the script beats a framework default, because the
    // person who wrote --port meant it.
    const explicit = /(?:--port[= ]|-p )(\d{2,5})/.exec(scripts[scriptName] ?? "");
    if (explicit) {
      out.port = Number(explicit[1]);
      out.notes.push(`port ${out.port} read from the script itself`);
    }
  }

  if (out.port === undefined && framework) {
    out.port = framework.defaultPort;
    out.notes.push(`port ${out.port} is ${framework.name}'s default — verify it`);
  }

  if (framework?.routeDirs) {
    for (const dir of framework.routeDirs) {
      const abs = join(root, dir);
      if (!existsSync(abs)) continue;
      out.routes = discoverRoutes(abs, framework.name);
      if (out.routes.length > 0) {
        out.notes.push(`${out.routes.length} route(s) found under ${dir}/`);
        break;
      }
    }
  }

  return out;
}

const ROUTE_FILE = /^(page|index|route|\+page)\.(tsx?|jsx?|svelte|vue|astro|mdx?)$/;
// Exact names, not prefixes: a prefix match here silently swallows /outreach
// and /buildings. The one deliberate prefix is '_', the convention for a
// directory that is explicitly not a route.
const SKIP_DIR = /^(node_modules|\.git|dist|build|out|\.next|\.nuxt|api)$|^_/;

/** Walk a file-based routing directory. Depth-capped: nobody reads 400 routes. */
function discoverRoutes(dir: string, framework: string, base = "", depth = 0): string[] {
  if (depth > 4) return [];
  const routes: string[] = [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return routes;
  }

  for (const entry of entries) {
    if (SKIP_DIR.test(entry)) continue;
    const abs = join(dir, entry);
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      continue;
    }

    if (isDir) {
      // Next.js route groups — (marketing) — are organisational, not URL segments.
      const segment = /^\(.*\)$/.test(entry) ? "" : `/${entry}`;
      routes.push(...discoverRoutes(abs, framework, base + segment, depth + 1));
    } else if (ROUTE_FILE.test(entry)) {
      routes.push(base === "" ? "/" : base);
    }

    if (routes.length > 40) break;
  }

  // Dynamic segments are written differently per framework; normalise to :id so
  // the generated goals read like URLs rather than like file paths.
  return [...new Set(routes.map((r) => r.replace(/\[\.\.\.[^\]]+\]|\[[^\]]+\]/g, ":id")))].sort();
}

export interface SuggestedScenario {
  key: string;
  goal: string;
  route: string;
}

/**
 * Turn discovered routes into starter scenarios (spec §6).
 *
 * Phrased as intent, never as clicks, for the same reason exploration targets
 * are: a scripted click reduces a probe to a macro and skips the getting-lost
 * that finds bugs. These are a starting point a person is expected to sharpen —
 * only they know what "done" means for their application.
 */
export function suggestScenarios(project: DetectedProject): SuggestedScenario[] {
  const INTENT: Array<{ match: RegExp; key: string; goal: (r: string) => string }> = [
    { match: /sign.?up|register|join/, key: "sign_up", goal: () => "Create a new account, then confirm you are signed in." },
    { match: /sign.?in|login|log.?in/, key: "sign_in", goal: () => "Sign in with an existing account and confirm you land somewhere signed-in." },
    { match: /pricing|plans/, key: "find_pricing", goal: () => "Find out what this costs, and what the cheapest paid option includes." },
    { match: /checkout|cart|basket/, key: "checkout", goal: () => "Buy something and confirm the order was actually placed." },
    { match: /settings|profile|account/, key: "change_settings", goal: () => "Change something about your profile and confirm it saved." },
    { match: /search/, key: "search", goal: () => "Search for something and confirm the results are relevant." },
    { match: /contact|support/, key: "contact", goal: () => "Get in touch through the site and confirm the message was sent." },
  ];

  const out: SuggestedScenario[] = [];
  for (const route of project.routes) {
    const hit = INTENT.find((i) => i.match.test(route));
    if (hit && !out.some((s) => s.key === hit.key)) {
      out.push({ key: hit.key, goal: hit.goal(route), route });
    }
  }

  if (out.length === 0 && project.routes.length > 0) {
    out.push({
      key: "explore",
      goal: "Starting from the home page, find the main thing this application is for and complete it.",
      route: "/",
    });
  }
  return out.slice(0, 4);
}
