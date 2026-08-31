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

  it("does not report a collapsed accordion as overlapping text", async () => {
    // Found by running this against a real site (Wayfield's FAQ). The Tailwind
    // grid-rows-[0fr] collapse leaves the answer at its full 42px height,
    // landing exactly on top of the next question — so it measures like text
    // on text and renders as nothing at all. Verified against the real DOM:
    // p top 68 h 42, next button top 69 h 67, 97% overlap.
    const issues = await audit(
      `<body style="margin:0;font:16px system-ui">
         <div style="border-top:1px solid #ddd">
           <button style="display:block;width:100%;padding:24px 0;text-align:left">Can we brand our bills of lading?</button>
           <div style="display:grid;grid-template-rows:0fr">
             <div style="overflow:hidden"><p style="margin:0">Fully. Upload your logo, choose a layout and set it once.</p></div>
           </div>
         </div>
         <div style="border-top:1px solid #ddd">
           <button style="display:block;width:100%;padding:24px 0;text-align:left">How do drivers learn the app?</button>
           <div style="display:grid;grid-template-rows:0fr">
             <div style="overflow:hidden"><p style="margin:0">The capture flow is four screens and needs no training.</p></div>
           </div>
         </div>
       </body>`,
    );
    expect(kinds(issues)).not.toContain("text_overlap");
  });

  it("still reports overlapping text inside a container that IS on screen", async () => {
    // The ancestor-clipping fix must only suppress what is clipped AWAY. An
    // overflow:hidden box the user can actually see is still fair game.
    const issues = await audit(
      `<body style="margin:0;font:16px system-ui">
         <div style="overflow:hidden;height:80px;width:300px">
           <p style="margin:0">Order total $148.20</p>
           <p style="margin:-20px 0 0 0">Free shipping over $150</p>
         </div>
       </body>`,
    );
    expect(kinds(issues)).toContain("text_overlap");
  });

  it("does not report a sticky bar sitting over page content as an overlap", async () => {
    // Found on Wayfield: a sticky header, a mobile drawer and a fixed footer
    // action bar all cover the scrolling content beneath them. Covering the
    // content is what they are for.
    const issues = await audit(
      `<body style="margin:0;font:16px system-ui">
         <p style="margin:0;padding:20px">Every delivery signed, sealed and searchable.</p>
         <div style="position:fixed;top:0;left:0;right:0;background:#eee;padding:20px">Sign and seal the POD</div>
       </body>`,
    );
    expect(kinds(issues)).not.toContain("text_overlap");
  });

  it("still reports two texts colliding INSIDE the same sticky bar", async () => {
    // The rule only forgives a layer over content, never a broken layer.
    const issues = await audit(
      `<body style="margin:0;font:16px system-ui">
         <div style="position:fixed;top:0;left:0;width:390px;height:80px;background:#eee">
           <span style="position:absolute;top:20px;left:10px;width:200px">Sign and seal the POD</span>
           <span style="position:absolute;top:24px;left:14px;width:190px">Add the name receiving</span>
         </div>
       </body>`,
    );
    expect(kinds(issues)).toContain("text_overlap");
  });

  it("does not report a rotated stamp as overlapping text", async () => {
    // Found on Wayfield's POD page: a tilted DELIVERED stamp with a date under
    // it. Rotate a box and getBoundingClientRect returns the axis-aligned hull,
    // which is bigger than the element and collides with its neighbour while
    // the ink never touches.
    const issues = await audit(
      `<body style="margin:0;font:16px system-ui">
         <div style="transform:rotate(-8deg);border:2px solid #2a7;width:200px;padding:8px;margin:60px">
           <p style="margin:0">DELIVERED</p>
           <p style="margin:0">Aug 29, 2026 · 16:34:22</p>
         </div>
       </body>`,
    );
    expect(kinds(issues)).not.toContain("text_overlap");
  });

  it("does not report a screen-reader skip link as clipped text", async () => {
    // The visually-hidden idiom: a 1px box with everything clipped away.
    // Flagging it would punish an accessibility good deed.
    const issues = await audit(
      `<body style="margin:0">
         <a href="#main" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap">Skip to content</a>
         <main id="main"><p>Real page content.</p></main>
       </body>`,
    );
    expect(issues).toEqual([]);
  });

  it("still reports text genuinely clipped by a visible container", async () => {
    // The fix must not blunt the actual detection: this box IS on screen and
    // IS cutting its text off.
    const issues = await audit(
      `<body style="margin:0"><div style="width:60px;height:24px;overflow:hidden;white-space:nowrap">Estimated delivery Tuesday</div></body>`,
    );
    expect(kinds(issues)).toContain("text_clipped");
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
