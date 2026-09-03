/**
 * PlaywrightDriver — the executor. Perceives via the in-page walker, dispatches
 * the closed action vocabulary, injects seeded perturbations, and captures
 * incidents (console, network, toasts, dialogs, popups).
 *
 * Trust rule enforced here: an element-targeted action NEVER dispatches to a
 * node whose current {role, name} no longer matches the descriptor captured
 * at perception time — that fails typed as "stale_target" instead of clicking
 * the wrong thing (a silent harness misclick would poison discrepancy data).
 */

import { chromium, firefox, webkit } from "playwright";
import type { Browser, BrowserContext, Frame, Locator, Page } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActOptions,
  ActOutcome,
  AgentAction,
  BrowserDriver,
  ConsoleEntry,
  DialogEvent,
  DriverOptions,
  IncidentDrain,
  NetworkEntry,
  Perception,
  PerturbationEvent,
  MoreContent,
  ResilientLocator,
  StepErrorKind,
  RngLike,
  StorageRead,
  StorageReadResult,
  TransientEvent,
} from "../core/types";
import {
  FILE_INPUT_SOURCE,
  IDENTITY_SOURCE,
  OPEN_SHADOW_SOURCE,
  TRANSIENT_OBSERVER_SOURCE,
  WALKER_SOURCE,
  WATCH_OVERLAY_SOURCE,
  WATCH_UPDATE_SOURCE,
} from "./perception";
import { LAYOUT_AUDIT_SOURCE } from "./layout";
import type { LayoutIssue } from "./layout";
import { generateUploadPng } from "./uploads";
import { signatureStrokes } from "./strokes";
import { Redactor } from "../core/redaction";
import { Rng } from "../core/rng";
import { DEFAULT_CHAOS, decideChaos, forcedDecisionFor } from "../chaos";
import type { ChaosEvent } from "../chaos";

const WAIT_CAP_MS = 2000;
/** Below this, a request is not what made anyone wait. */
const SLOW_REQUEST_MS = 500;
/** Watch mode pacing: slow every Playwright op, and let the cursor glide land. */
const WATCH_SLOW_MO_MS = 220;
const WATCH_CURSOR_SETTLE_MS = 520;

const norm = (s: string) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();

function nameMatch(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return true;
  if (!na || !nb) return false;
  return na.includes(nb) || nb.includes(na);
}

interface RefInfo {
  frameIndex: number;
  desc: ResilientLocator;
}

interface WalkedElement {
  ref: string;
  role: string;
  name: string;
  nth: number;
  value?: string;
  disabled?: boolean;
  occluded?: boolean;
  selected?: boolean;
  sensitive?: boolean;
  blank?: boolean;
  options?: Array<{ value: string; label: string }>;
}

interface WalkResult {
  url: string;
  title: string;
  textDigest: string;
  modalOpen?: string;
  moreContent?: MoreContent[];
  elements: WalkedElement[];
}

class PlaywrightDriver implements BrowserDriver {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private refMap = new Map<string, RefInfo>();
  private uploadPath = "";

  private consoleBuf: ConsoleEntry[] = [];
  private networkBuf: NetworkEntry[] = [];
  private transientBuf: string[] = [];
  private transientEventBuf: TransientEvent[] = [];
  private dialogBuf: DialogEvent[] = [];
  private tabSwitched = false;
  /** context.on("page") fires for our own first page too — never wire twice. */
  private wired = new WeakSet<Page>();
  /** Chaos: seeded stream, request counter, and what actually got injected. */
  private chaosRng: RngLike;
  private chaosOrdinal = 0;
  private chaosEvents: ChaosEvent[] = [];
  private videoPath?: string;
  /** Actions dispatched so far — shown in the watch HUD. */
  private actCount = 0;

  /** Applied as evidence is captured — secrets never reach the trace. */
  private readonly redactor: Redactor;

  constructor(private opts: DriverOptions) {
    this.redactor =
      opts.redactor ??
      new Redactor({ enabled: false, fieldPatterns: [], valuePatterns: [], mask: "[redacted]" });
    // Its own stream, forked by label rather than drawn from a shared counter,
    // so enabling chaos cannot reshuffle the persona's perturbation rolls for
    // the same seed.
    this.chaosRng = new Rng(opts.chaosSeed ?? "chaos").fork("chaos");
  }

  async start(): Promise<void> {
    mkdirSync(this.opts.workDir, { recursive: true });
    this.uploadPath = join(this.opts.workDir, "upload.png");
    writeFileSync(
      this.uploadPath,
      generateUploadPng(this.opts.uploadSeed, this.opts.uploadSizeKB),
    );

    // Three real implementations, not a flag. A finding is only ever quoted
    // against the engine it was observed in.
    const engines = { chromium, firefox, webkit };
    const launcher = engines[this.opts.engine ?? "chromium"];
    this.browser = await launcher.launch({
      headless: this.opts.headless,
      ...(this.opts.watch ? { slowMo: WATCH_SLOW_MO_MS } : {}),
    });
    const viewport =
      this.opts.device === "mobile"
        ? { width: 390, height: 844 }
        : { width: 1280, height: 800 };

    this.context = await this.browser.newContext({
      viewport,
      ...(this.opts.device === "mobile"
        ? {
            userAgent:
              "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            hasTouch: true,
            isMobile: true,
          }
        : {}),
      // Video is written by Playwright on context.close(), so it costs nothing
      // during the run and cannot slow an action down or change its timing.
      ...(this.opts.recordVideo
        ? { recordVideo: { dir: join(this.opts.workDir, "video"), size: viewport } }
        : {}),
    });
    await this.installChaos();

    // Bind BEFORE the init script so in-page toasts reach Node the instant
    // they fire — a document that navigates away takes its DOM with it.
    await this.context.exposeFunction("__abtPushTransient", (text: string) => {
      if (typeof text === "string" && text.length > 0) {
        const safe = this.redactor.text(text.slice(0, 300));
        this.transientBuf.push(safe);
        this.transientEventBuf.push({ text: safe, atMs: Date.now() });
      }
    });
    // Before everything else: a closed shadow root cannot be opened after
    // the fact, so this has to beat the application's first script.
    await this.context.addInitScript(OPEN_SHADOW_SOURCE);
    await this.context.addInitScript(TRANSIENT_OBSERVER_SOURCE);
    // The goal flag must be set BEFORE the overlay script reads it — that is
    // what tells the overlay to draw the HUD and animate. Headless runs get
    // the cursor alone, so replay screenshots still show where a click landed.
    if (this.opts.watch) {
      await this.context.addInitScript(
        `window.__abt_hud_goal = ${JSON.stringify(this.opts.goal ?? "")};`,
      );
    }
    await this.context.addInitScript(WATCH_OVERLAY_SOURCE);

    this.page = await this.context.newPage();
    this.wirePage(this.page);

    this.context.on("page", (newPage) => {
      if (this.wired.has(newPage)) return; // our own page, already wired
      // A popup / new tab: adopt it as active so the agent isn't stranded.
      this.page = newPage;
      this.wirePage(newPage);
      this.tabSwitched = true;
      newPage.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
    });
    await this.page.goto(this.opts.appUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(this.opts.actionTimeoutMs, 10_000),
    });
  }

  /**
   * Route interception for environmental chaos.
   *
   * Every decision is drawn from the run's seeded stream and recorded, so a
   * replay can force the identical conditions with no randomness at all — a
   * finding that only reproduces sometimes is not one you can hand to anyone.
   *
   * Replay supplies `forcedChaos`, and then the recorded event list is the only
   * source of truth: no rules are consulted and no dice are rolled.
   */
  private async installChaos(): Promise<void> {
    const chaos = this.opts.chaos;
    const forced = this.opts.forcedChaos;
    if (!chaos?.enabled && !forced?.length) return;

    const context = this.context;
    if (!context) return;

    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      const method = request.method();
      const ordinal = this.chaosOrdinal++;

      const decision = forced
        ? forcedDecisionFor(forced, ordinal)
        : decideChaos(chaos ?? DEFAULT_CHAOS, this.chaosRng, { url, method, ordinal });

      if (!decision) {
        await route.continue().catch(() => {});
        return;
      }

      this.chaosEvents.push({
        url: this.redactor.text(url),
        method,
        effect: decision.effect,
        detail: decision.detail,
        seq: ordinal,
      });

      try {
        switch (decision.effect) {
          case "delay":
            // Hold the response, then let it through untouched. This is the
            // condition that pairs with an impatient persona to produce a real
            // double-submit against a healthy application.
            await new Promise((r) => setTimeout(r, decision.rule.delayMs ?? 2000));
            await route.continue();
            break;
          case "fail":
          case "offline":
            await route.abort("failed");
            break;
          case "status":
            await route.fulfill({
              status: decision.rule.status ?? 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "injected by appbacktest chaos" }),
            });
            break;
        }
      } catch {
        // The page may have navigated away mid-flight; a dead route is not a
        // failure of the run.
      }
    });
  }

  /** Chaos events recorded so far, drained into the step record. */
  /**
   * Did chaos delay this URL during the current step?
   *
   * Matched on URL rather than request identity, because the route handler and
   * the requestfinished event see different request objects. A false positive
   * only suppresses a performance finding; a false negative would report our
   * own injected latency as the application being slow, which is the harness
   * blaming the app for its own work — much the worse error.
   */
  private wasInjected(url: string): boolean {
    return this.chaosEvents.some((e) => {
      if (e.effect !== "delay") return false;
      const bare = e.url.split("?")[0] ?? e.url;
      return url.startsWith(bare) || bare.startsWith(url.split("?")[0] ?? url);
    });
  }

  drainChaos(): ChaosEvent[] {
    const events = this.chaosEvents;
    this.chaosEvents = [];
    return events;
  }

  private wirePage(page: Page): void {
    if (this.wired.has(page)) return;
    this.wired.add(page);
    page.on("console", (msg) => {
      const type = msg.type();
      if (type === "error" || type === "warning") {
        this.consoleBuf.push({
          level: type === "error" ? "error" : "warning",
          text: this.redactor.text(msg.text().slice(0, 400)),
          atMs: Date.now(),
        });
      }
    });
    page.on("pageerror", (err) => {
      this.consoleBuf.push({
        level: "error",
        text: this.redactor.text(`pageerror: ${String(err.message ?? err).slice(0, 400)}`),
        atMs: Date.now(),
      });
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "";
      if (failure.includes("ERR_ABORTED")) return; // navigation-cancelled noise
      this.networkBuf.push({
        method: req.method(),
        url: this.redactor.url(req.url()),
        status: -1,
        atMs: Date.now(),
      });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        this.networkBuf.push({
          method: res.request().method(),
          url: this.redactor.url(res.url()),
          status: res.status(),
          atMs: Date.now(),
        });
      }
    });

    // Slow requests, for performance reporting. Only the slow ones are kept:
    // recording every asset would bloat the record without adding signal, and
    // the interesting question is "what made a person wait", not "what loaded".
    page.on("requestfinished", (req) => {
      try {
        const timing = req.timing();
        const duration = timing.responseEnd - timing.startTime;
        if (!Number.isFinite(duration) || duration < SLOW_REQUEST_MS) return;
        const url = this.redactor.url(req.url());
        this.networkBuf.push({
          method: req.method(),
          url,
          status: 0, // completed; the status itself is not the point here
          atMs: Date.now(),
          durationMs: Math.round(duration),
          // A request this harness deliberately held is not the app being slow.
          ...(this.wasInjected(req.url()) ? { injected: true } : {}),
        });
      } catch {
        // timing() throws for some request types — never fail a run over it
      }
    });
    page.on("dialog", (dialog) => {
      const accept = dialog.type() !== "beforeunload";
      this.dialogBuf.push({
        dialogType: dialog.type(),
        message: this.redactor.text(dialog.message().slice(0, 300)),
        response: accept ? "accept" : "dismiss",
        atMs: Date.now(),
      });
      (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
    });
    page.on("filechooser", (chooser) => {
      chooser
        .setFiles(this.uploadPath)
        .then(() => this.transientBuf.push("file chosen: upload.png"))
        .catch(() => {});
    });
  }

  private mustPage(): Page {
    if (!this.page) throw new Error("driver not started");
    return this.page;
  }

  private frameForRef(ref: string): Frame {
    const page = this.mustPage();
    const info = this.refMap.get(ref);
    const frames = page.frames();
    if (info && info.frameIndex < frames.length) return frames[info.frameIndex]!;
    return page.mainFrame();
  }

  async perceive(): Promise<Perception> {
    const page = this.mustPage();
    await this.harvestTransients();
    this.refMap.clear();

    const frames = page.frames();
    let main: WalkResult | undefined;
    const elements: Perception["elements"] = [];

    for (let i = 0; i < frames.length && elements.length < 80; i++) {
      const frame = frames[i]!;
      let walked: WalkResult;
      try {
        walked = (await frame.evaluate(`${WALKER_SOURCE}(${JSON.stringify(`f${i}`)})`)) as WalkResult;
      } catch {
        continue; // detached / cross-origin-restricted frame
      }
      if (i === 0) main = walked;
      const frameUrl = i === 0 ? undefined : frame.url();
      for (const el of walked.elements) {
        if (elements.length >= 80) break;
        const desc: ResilientLocator = { role: el.role, name: el.name, nth: el.nth };
        if (frameUrl) desc.frameUrl = frameUrl;
        this.refMap.set(el.ref, { frameIndex: i, desc });
        elements.push({
          ref: el.ref,
          role: el.role,
          name: el.name,
          nth: el.nth,
          ...(el.value !== undefined ? { value: el.value } : {}),
          ...(el.disabled ? { disabled: true } : {}),
          ...(el.occluded ? { occluded: true } : {}),
          ...(el.selected !== undefined ? { selected: el.selected } : {}),
          ...(el.sensitive ? { sensitive: true } : {}),
          ...(el.blank !== undefined ? { blank: el.blank } : {}),
          ...(el.options ? { options: el.options } : {}),
        });
      }
    }

    // Layout audit on the main frame only. Cross-frame geometry is not
    // comparable — an iframe's coordinates are its own — so measuring across
    // them would invent overlaps that no person could see.
    let layout: LayoutIssue[] = [];
    try {
      layout = (await page.evaluate(LAYOUT_AUDIT_SOURCE)) as LayoutIssue[];
    } catch {
      // A page mid-navigation cannot be measured; never fail a run over it.
    }

    return {
      url: main?.url ?? page.url(),
      title: main?.title ?? "",
      textDigest: main?.textDigest ?? "",
      ...(main?.modalOpen ? { modalOpen: main.modalOpen } : {}),
      ...(main?.moreContent?.length ? { moreContent: main.moreContent } : {}),
      ...(layout.length > 0 ? { layout } : {}),
      elements,
    };
  }

  describeRef(ref: string): ResilientLocator | undefined {
    return this.refMap.get(ref)?.desc;
  }

  async resolveLocator(locator: ResilientLocator): Promise<string | undefined> {
    await this.perceive(); // fresh walk re-stamps refs and refills refMap
    const candidates: Array<{ ref: string; desc: ResilientLocator }> = [];
    for (const [ref, info] of this.refMap) {
      if (info.desc.role !== locator.role) continue;
      if (!nameMatch(info.desc.name, locator.name)) continue;
      if (locator.frameUrl && info.desc.frameUrl !== locator.frameUrl) continue;
      candidates.push({ ref, desc: info.desc });
    }
    if (candidates.length === 0) return undefined;
    const exact = candidates.filter((c) => norm(c.desc.name) === norm(locator.name));
    const pool = exact.length > 0 ? exact : candidates;
    const byNth = pool.find((c) => c.desc.nth === locator.nth);
    return (byNth ?? pool[0]!).ref;
  }

  async act(action: AgentAction, opts: ActOptions): Promise<ActOutcome> {
    const page = this.mustPage();
    const urlBefore = page.url();
    this.actCount += 1;
    const perturbations: PerturbationEvent[] = [];
    const fail = (errorKind: StepErrorKind, error: string): ActOutcome => ({
      ok: false,
      error,
      errorKind,
      urlAfter: page.url(),
      perturbations,
    });

    try {
      let resolvedTarget: ResilientLocator | undefined;
      /** Set when the typed value must not be written to the trace. */
      let redactedText: string | undefined;

      if (
        action.kind === "click" ||
        action.kind === "type" ||
        action.kind === "select" ||
        action.kind === "upload" ||
        action.kind === "draw" ||
        action.kind === "drag"
      ) {
        let ref = action.ref;
        let stored = this.refMap.get(ref)?.desc;
        if (!stored) {
          return fail("not_found", `unknown ref "${ref}" — refs are only valid for the latest perception`);
        }

        // Identity re-verification at dispatch time.
        let frame = this.frameForRef(ref);
        let identity = await this.readIdentity(frame, ref);
        if (!identity) {
          // Node detached since perception — re-resolve by descriptor, once.
          const newRef = await this.resolveLocator(stored);
          if (!newRef) {
            return fail("stale_target", `target ${stored.role} "${stored.name}" disappeared before dispatch`);
          }
          ref = newRef;
          stored = this.refMap.get(ref)?.desc ?? stored;
          frame = this.frameForRef(ref);
          identity = await this.readIdentity(frame, ref);
        }
        if (!identity || identity.role !== stored.role || !nameMatch(identity.name, stored.name)) {
          const now = identity ? `${identity.role} "${identity.name}"` : "gone";
          return fail(
            "stale_target",
            `target changed since perception: expected ${stored.role} "${stored.name}", found ${now} — not dispatched`,
          );
        }
        resolvedTarget = { ...stored, name: identity.name };

        const sel = `[data-abt-ref="${ref}"]`;
        const loc = frame.locator(sel).first();
        const timeout = this.opts.actionTimeoutMs;
        await this.showIntent(frame, sel, this.describeForHud(action, identity.name), action.kind === "click");

        if (action.kind === "click") {
          const doubled = opts.forcedPerturbations
            ? opts.forcedPerturbations.some((p) => p.kind === "double_click")
            : opts.rng.chance(opts.persona.doubleClickChance);
          if (doubled) {
            // Same-task double dispatch — no await between the two clicks, so
            // the second cannot be preempted by the first request's response.
            // This is the recorded, replayable race stimulus.
            await frame.evaluate(
              `((sel) => { const el = document.querySelector(sel); if (!el) throw new Error("gone"); el.click(); el.click(); })(${JSON.stringify(sel)})`,
            );
            perturbations.push({ kind: "double_click" });
          } else {
            await loc.click({ timeout });
          }
        } else if (action.kind === "type") {
          // The real value is typed; only the RECORD is masked. Determined by
          // the field's identity (password input / sensitive-looking name).
          if (this.redactor.isSensitiveField(identity.name, identity.role)) {
            redactedText = this.redactor.maskField();
          }
          await loc.fill(action.text, { timeout });
          if (action.pressEnter) await loc.press("Enter", { timeout });
        } else if (action.kind === "select") {
          try {
            await loc.selectOption({ value: action.value }, { timeout });
          } catch {
            await loc.selectOption({ label: action.value }, { timeout });
          }
        } else if (action.kind === "draw") {
          await this.drawOn(loc, timeout);
        } else if (action.kind === "drag") {
          const destInfo = this.refMap.get(action.toRef);
          if (!destInfo) {
            return fail(
              "not_found",
              `unknown destination ref "${action.toRef}" — refs are only valid for the latest perception`,
            );
          }
          const destFrame = this.frameForRef(action.toRef);
          const destLoc = destFrame.locator(`[data-abt-ref="${action.toRef}"]`).first();
          await this.dragBetween(loc, destLoc, timeout);
        } else {
          // upload: resolve the associated (usually hidden) file input.
          const foundInput = (await frame.evaluate(
            `${FILE_INPUT_SOURCE}(${JSON.stringify(sel)})`,
          )) as boolean;
          if (foundInput) {
            await frame.locator("[data-abt-upload]").first().setInputFiles(this.uploadPath, { timeout });
            this.transientBuf.push("file chosen: upload.png");
          } else {
            // No associated input findable — click and let the global
            // filechooser handler satisfy the chooser.
            await loc.click({ timeout });
            await page.waitForTimeout(400);
          }
        }
      } else if (action.kind === "navigate") {
        await this.showIntent(undefined, undefined, this.describeForHud(action), false);
        const target = new URL(action.url, this.opts.appUrl);
        const app = new URL(this.opts.appUrl);
        if (target.origin !== app.origin) {
          return fail("invalid_action", `navigation blocked: ${target.origin} is outside the app origin ${app.origin}`);
        }
        await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: this.opts.actionTimeoutMs });
      } else {
        await this.showIntent(undefined, undefined, this.describeForHud(action), false);
        if (action.kind === "back") {
          await page.goBack({ waitUntil: "domcontentloaded", timeout: this.opts.actionTimeoutMs }).catch(() => {});
        } else if (action.kind === "press") {
          await page.keyboard.press(action.key);
        } else if (action.kind === "scroll") {
          await page.mouse.wheel(0, action.direction === "down" ? 600 : -600);
        } else if (action.kind === "wait") {
          await page.waitForTimeout(Math.min(action.ms, WAIT_CAP_MS));
        }
        // done / give_up: narrated above, no browser work.
      }

      await page.waitForLoadState("load", { timeout: 1500 }).catch(() => {});
      if (action.kind === "click" && this.mustPage().url() === urlBefore) {
        // A click's navigation may not have STARTED yet (the old document's
        // load state resolves instantly) — give an in-flight navigation a
        // beat so urlAfter reflects where the click actually took the user.
        await page.waitForTimeout(300);
        await this.mustPage()
          .waitForLoadState("domcontentloaded", { timeout: 1200 })
          .catch(() => {});
      }
      await this.harvestTransients();
      // The next decision is an LLM round-trip — say so, or the HUD looks stuck.
      if (action.kind !== "done" && action.kind !== "give_up") {
        await this.showIntent(undefined, undefined, "thinking about the next step…", false);
      }
      return {
        ok: true,
        urlAfter: this.redactor.url(this.mustPage().url()),
        perturbations,
        ...(resolvedTarget ? { resolvedTarget } : {}),
        ...(redactedText !== undefined ? { redactedText } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const kind: StepErrorKind = /Timeout/i.test(message)
        ? "timeout"
        : /net::|ERR_|navigat/i.test(message)
          ? "navigation_error"
          : "not_found";
      await this.harvestTransients();
      return fail(kind, message.slice(0, 300));
    }
  }

  /**
   * Put the drawn cursor on the target and narrate the action.
   *
   * Runs in every mode: the cursor is evidence, not decoration, and a replay
   * screenshot without it cannot show which control was hit. Only the glide
   * delay is watch-only — headless placement is instant so it costs nothing.
   * Never throws; presentation must not fail a run.
   */
  private async showIntent(
    frame: Frame | undefined,
    selector: string | undefined,
    label: string,
    pulse: boolean,
  ): Promise<void> {
    try {
      const target = frame ?? this.mustPage().mainFrame();
      const step = `step ${this.actCount}`;
      await target.evaluate(
        `${WATCH_UPDATE_SOURCE}(${JSON.stringify(selector ?? null)}, ${JSON.stringify(label)}, ${pulse}, ${JSON.stringify(step)})`,
      );
      if (selector && this.opts.watch) {
        await this.mustPage().waitForTimeout(WATCH_CURSOR_SETTLE_MS);
      }
    } catch {
      // overlay missing mid-navigation — irrelevant to the run
    }
  }

  private describeForHud(action: AgentAction, targetName?: string): string {
    const on = targetName ? ` “${targetName}”` : "";
    switch (action.kind) {
      case "click":
        return `clicking${on}`;
      case "type":
        return `typing “${action.text.slice(0, 40)}”${targetName ? ` into${on}` : ""}`;
      case "select":
        return `choosing “${action.value}”${on}`;
      case "upload":
        return `attaching a file via${on}`;
      case "draw":
        return `signing${on}`;
      case "drag":
        return `dragging${on}`;
      case "navigate":
        return `going to ${action.url}`;
      case "press":
        return `pressing ${action.key}`;
      case "scroll":
        return `scrolling ${action.direction}`;
      case "back":
        return "going back";
      case "wait":
        return "waiting for the page";
      case "done":
        return `done — ${action.outcome}: ${action.summary.slice(0, 70)}`;
      case "give_up":
        return `giving up — ${action.reason.slice(0, 70)}`;
    }
  }

  /**
   * Ink a pad with a seeded stroke.
   *
   * Pointer events rather than mouse events, because that is what a signature
   * pad listens for — they cover finger, stylus and mouse in one path, and a
   * pad written for `pointerdown` never sees a `mousedown`.
   *
   * The whole path is dispatched between one down and one up. A pad that
   * commits on pointerup would otherwise record a row of separate dots, and a
   * pad that requires movement would reject them.
   */
  private async drawOn(loc: Locator, timeout: number): Promise<void> {
    const page = this.mustPage();
    await loc.scrollIntoViewIfNeeded({ timeout });
    const box = await loc.boundingBox({ timeout });
    if (!box) throw new Error("the pad has no size on screen, so there is nowhere to sign");

    // Forked by label, so adding a signature to a run cannot reshuffle the
    // perturbation rolls for the same seed.
    const strokes = signatureStrokes(this.chaosRng.fork(`draw:${this.actCount}`), {
      width: box.width,
      height: box.height,
    });

    for (const stroke of strokes) {
      const first = stroke[0]!;
      await page.mouse.move(box.x + first.x, box.y + first.y);
      await page.mouse.down();
      for (const p of stroke.slice(1)) {
        await page.mouse.move(box.x + p.x, box.y + p.y);
      }
      await page.mouse.up();
    }
  }

  /**
   * Drag one element onto another, covering both idioms.
   *
   * HTML5 drag-and-drop and pointer-driven libraries (dnd-kit, SortableJS) are
   * unrelated mechanisms, and an implementation that speaks only one does
   * nothing at all on the other — silently, which is the worst kind of nothing:
   * the action reports ok and the run looks green.
   *
   * So: the manual pointer path first, with real intermediate movement,
   * because those libraries impose a movement threshold and ignore a
   * teleport. If the source declares `draggable`, Playwright's dragTo runs
   * afterwards to drive the browser's own protocol, which manual mouse input
   * does not trigger.
   */
  private async dragBetween(from: Locator, to: Locator, timeout: number): Promise<void> {
    const page = this.mustPage();
    await from.scrollIntoViewIfNeeded({ timeout });
    const a = await from.boundingBox({ timeout });
    const b = await to.boundingBox({ timeout });
    if (!a || !b) throw new Error("one end of the drag has no size on screen");

    const start = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    const end = { x: b.x + b.width / 2, y: b.y + b.height / 2 };

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    const STEPS = 8;
    for (let i = 1; i <= STEPS; i++) {
      const t = i / STEPS;
      await page.mouse.move(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t);
    }
    await page.mouse.up();

    const isHtml5 = await from.evaluate((el) => el.getAttribute("draggable") === "true").catch(() => false);
    if (isHtml5) {
      // Chromium does not synthesise dragstart from injected mouse input, so
      // the HTML5 protocol needs Playwright's own implementation of it.
      await from.dragTo(to, { timeout }).catch(() => {});
    }
  }

  private async readIdentity(frame: Frame, ref: string): Promise<{ role: string; name: string } | null> {
    const sel = `[data-abt-ref="${ref}"]`;
    try {
      return (await frame.evaluate(`${IDENTITY_SOURCE}(${JSON.stringify(sel)})`)) as {
        role: string;
        name: string;
      } | null;
    } catch {
      return null;
    }
  }

  private async harvestTransients(): Promise<void> {
    const page = this.page;
    if (!page) return;
    try {
      const found = (await page.evaluate(
        "(() => { const a = window.__abt_transients || []; window.__abt_transients = []; return a; })()",
      )) as string[];
      for (const t of found) {
        const safe = this.redactor.text(t);
        this.transientBuf.push(safe);
        this.transientEventBuf.push({ text: safe, atMs: Date.now() });
      }
    } catch {
      // page navigating — transients from the old document are gone; fine.
    }
  }

  drainIncidents(): IncidentDrain {
    const drain: IncidentDrain = {
      consoleDelta: this.consoleBuf,
      networkDelta: this.networkBuf,
      transientMessages: this.transientBuf,
      transientEvents: this.transientEventBuf,
      dialogs: this.dialogBuf,
      tabSwitched: this.tabSwitched,
    };
    this.consoleBuf = [];
    this.networkBuf = [];
    this.transientBuf = [];
    this.transientEventBuf = [];
    this.dialogBuf = [];
    this.tabSwitched = false;
    return drain;
  }

  async visibleText(): Promise<string> {
    try {
      return (await this.mustPage().evaluate(
        "(() => (document.body ? document.body.innerText : ''))()",
      )) as string;
    } catch {
      return "";
    }
  }

  currentUrl(): string {
    return this.mustPage().url();
  }

  async contextGet(url: string): Promise<{ status: number; body: string }> {
    if (!this.context) throw new Error("driver not started");
    const res = await this.context.request.get(url, { timeout: 5000, failOnStatusCode: false });
    return { status: res.status(), body: await res.text() };
  }

  /**
   * Read one key out of the page's own storage.
   *
   * There is deliberately no write counterpart, and the caller passes names
   * rather than code: the snippets below are the only storage access this tool
   * has, and neither of them can mutate anything. That is what makes "a
   * storage check cannot disturb the app it is measuring" a property of the
   * code instead of a claim.
   *
   * Failures are thrown, not returned — a page that refuses the read is a
   * check that could not be evaluated, which is a different thing from a key
   * that is not there.
   */
  async readStorage(req: StorageRead): Promise<StorageReadResult> {
    const page = this.mustPage();
    if (req.area !== "indexeddb") {
      const store = req.area === "local" ? "localStorage" : "sessionStorage";
      const raw = (await page.evaluate(
        `(() => { const v = window.${store}.getItem(${JSON.stringify(req.key)}); ` +
          `return v === null ? null : String(v); })()`,
      )) as string | null;
      return raw === null ? { found: false, value: undefined } : { found: true, value: raw };
    }

    // IndexedDB is callback-based and asynchronous, so the snippet resolves a
    // promise Playwright awaits.
    //
    // The listing is not a nicety. `indexedDB.open(name)` CREATES the database
    // when it is absent, at version 1 with no object stores — and the app's
    // own `open(name, 1)` would then find a matching version, skip
    // onupgradeneeded, and never create its stores. Looking would have broken
    // the app. So a database we have not seen listed is never opened.
    const result = (await page.evaluate(`(() => new Promise((resolve, reject) => {
      const listed = indexedDB.databases ? indexedDB.databases() : Promise.resolve(null);
      listed.then((dbs) => {
      if (dbs && !dbs.some((d) => d.name === ${JSON.stringify(req.database)})) {
        reject(new Error("database " + ${JSON.stringify(req.database)} + " does not exist"));
        return;
      }
      const req = indexedDB.open(${JSON.stringify(req.database)});
      // Belt and braces, and the only guarantee that does not depend on
      // databases() being available: onupgradeneeded fires ONLY for a database
      // that was not already there, so this is the moment we learn the read
      // would have created one. Aborting the version-change transaction undoes
      // it — the open then fails, and nothing was left behind.
      var absent = false;
      req.onupgradeneeded = (ev) => {
        absent = true;
        try { ev.target.transaction.abort(); } catch (e) {}
      };
      req.onerror = () => reject(new Error(absent
        ? "database " + ${JSON.stringify(req.database)} + " does not exist"
        : "cannot open database " + ${JSON.stringify(req.database)}));
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(${JSON.stringify(req.store)})) {
          db.close();
          reject(new Error("object store " + ${JSON.stringify(req.store)} + " not found in database " + ${JSON.stringify(req.database)}));
          return;
        }
        let out;
        try {
          out = db.transaction(${JSON.stringify(req.store)}, "readonly").objectStore(${JSON.stringify(req.store)});
        } catch (err) {
          db.close();
          reject(err);
          return;
        }
        const get = ${req.key === undefined ? "out.getAll()" : `out.get(${JSON.stringify(req.key)})`};
        get.onerror = () => { db.close(); reject(new Error("read failed")); };
        get.onsuccess = () => {
          db.close();
          const v = get.result;
          resolve(v === undefined ? { found: false } : { found: true, value: v });
        };
      };
      }, reject);
    }))()`)) as { found: boolean; value?: unknown };
    return { found: result.found, value: result.value };
  }

  async screenshot(absPath: string): Promise<void> {
    await this.mustPage().screenshot({ path: absPath, fullPage: false });
  }

  async close(): Promise<void> {
    // The context must close before the browser, because Playwright only
    // finalises the video file on context close — killing the browser first
    // leaves a truncated, unplayable .webm.
    if (this.opts.recordVideo) {
      const video = this.page?.video();
      await this.context?.close().catch(() => {});
      try {
        this.videoPath = video ? await video.path() : undefined;
      } catch {
        this.videoPath = undefined; // recording failed; not worth failing a run
      }
    }
    await this.browser?.close().catch(() => {});
  }

  /** Absolute path of the recorded video, once close() has finalised it. */
  videoFile(): string | undefined {
    return this.videoPath;
  }
}

export function createDriver(opts: DriverOptions): BrowserDriver {
  return new PlaywrightDriver(opts);
}
