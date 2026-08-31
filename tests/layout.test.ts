/**
 * The in-page layout audit, against real Chromium.
 *
 * Two directions matter equally. A missed defect costs one finding; a FALSE
 * defect costs a developer a trip to a screenshot to discover nothing is wrong,
 * and a few of those and nobody opens the section again. So the clean page
 * asserting *zero* issues is the more important half of this file.
 */
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LAYOUT_AUDIT_SOURCE } from "../src/browser/layout";
import type { LayoutIssue } from "../src/core/types";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 800, height: 600 } });
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

async function audit(html: string): Promise<LayoutIssue[]> {
  await page.setContent(html);
  return (await page.evaluate(LAYOUT_AUDIT_SOURCE)) as LayoutIssue[];
}
const kinds = (issues: LayoutIssue[]) => new Set(issues.map((i) => i.kind));

const CLEAN = `<!doctype html><html><body style="margin:0;font:16px system-ui">
  <header style="padding:16px"><h1>Checkout</h1></header>
  <main style="padding:16px">
    <p>Review your order before paying.</p>
    <div><span>Order total</span> <strong>$148.20</strong></div>
    <label for="promo">Promo code</label><input id="promo">
    <button style="margin-top:12px">Place order</button>
    <span style="background:#eee;padding:2px 6px">2 items</span>
  </main>
</body></html>`;

const BROKEN = `<!doctype html><html><body style="margin:0;font:16px system-ui">
  <div style="position:relative;height:120px">
    <div style="position:absolute;left:20px;top:20px;width:200px">Order total $148.20</div>
    <div style="position:absolute;left:24px;top:22px;width:190px">Free shipping over $150</div>
  </div>
  <div style="width:60px;overflow:hidden;white-space:nowrap">Estimated delivery Tuesday</div>
  <div style="font-size:7px">Terms and conditions apply to this offer</div>
  <button style="position:absolute;left:3000px;top:10px">Apply promo</button>
</body></html>`;

describe("layout audit", () => {
  it("reports nothing at all on an ordinary, correct page", async () => {
    // The false-positive gate. A badge next to a button, a label beside an
    // input, nested text — none of it is a defect, and flagging any of it is
    // how this whole category gets ignored.
    expect(await audit(CLEAN)).toEqual([]);
  });

  it("finds all five defects on a page built with them", async () => {
    const found = kinds(await audit(BROKEN));
    expect(found).toContain("text_overlap");
    expect(found).toContain("text_clipped");
    expect(found).toContain("tiny_text");
    expect(found).toContain("offscreen_control");
    expect(found).toContain("page_overflow");
  });

  it("names both texts in an overlap, so the finding is actionable", async () => {
    const overlap = (await audit(BROKEN)).find((i) => i.kind === "text_overlap");
    expect(overlap!.detail).toMatch(/Order total/);
    expect(overlap!.detail).toMatch(/Free shipping/);
  });

  it("does not call a badge inside a button an overlap", async () => {
    // An element containing another is a normal composition, not text on text.
    const issues = await audit(
      `<body style="margin:0"><button style="padding:8px">Save <span style="font-size:12px">(2)</span></button></body>`,
    );
    expect(kinds(issues)).not.toContain("text_overlap");
  });

  it("does not call a scrollable box clipped text", async () => {
    // overflow:auto means the user can reach the rest of it.
    const issues = await audit(
      `<body style="margin:0"><div style="width:60px;overflow:auto;white-space:nowrap">Estimated delivery Tuesday</div></body>`,
    );
    expect(kinds(issues)).not.toContain("text_clipped");
  });

  it("does not call ellipsis truncation a defect", async () => {
    // Deliberate truncation is a design decision, and the full text is
    // normally available on hover or on another screen.
    const issues = await audit(
      `<body style="margin:0"><div style="width:60px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Estimated delivery Tuesday</div></body>`,
    );
    expect(kinds(issues)).not.toContain("text_clipped");
  });

  it("ignores a control that is merely below the fold", async () => {
    // Vertical offscreen is normal scrolling. Only sideways is unreachable.
    const issues = await audit(
      `<body style="margin:0"><div style="height:3000px"></div><button>Footer action</button></body>`,
    );
    expect(kinds(issues)).not.toContain("offscreen_control");
  });

  it("never reports AppBacktest's own overlay", async () => {
    // Reporting our drawn cursor as a layout defect would be the harness
    // inventing a bug in somebody else's application.
    const issues = await audit(
      `<body style="margin:0"><div data-abt-ui style="position:fixed;left:0;top:0;font-size:6px">probe cursor HUD</div>
       <p style="position:absolute;left:0;top:0">Real page text here</p></body>`,
    );
    expect(issues).toEqual([]);
  });
});
