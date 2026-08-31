/**
 * Layout defect detection (fills the long-empty `visual_bug` category).
 *
 * Measured from DOM geometry, deliberately not from pixels. Overlapping text
 * is a fact about two rectangles; asking a vision model whether a screenshot
 * "looks wrong" produces confident guesses that cannot be reproduced, and this
 * tool's whole premise is that the verdict comes from deterministic code.
 *
 * Every rule here is tuned to under-report. A false visual finding is worse
 * than a missed one: it costs a developer a trip to a screenshot to discover
 * nothing is wrong, and a few of those and nobody reads the section again.
 */

export interface LayoutIssue {
  kind: "text_overlap" | "text_clipped" | "page_overflow" | "offscreen_control" | "tiny_text";
  /** What a person would say is wrong. */
  detail: string;
  /** Accessible name or text snippet of the element involved. */
  element: string;
}

/**
 * In-page layout audit. Runs inside perceive(), returns LayoutIssue[].
 *
 * Excludes AppBacktest's own overlay (data-abt-ui) throughout — reporting our
 * drawn cursor as a layout defect would be the harness inventing a bug.
 */
export const LAYOUT_AUDIT_SOURCE = `(() => {
  const OUR_UI = (el) => el.closest && el.closest("[data-abt-ui]");
  const issues = [];
  const push = (kind, detail, element) => {
    if (issues.length < 25) issues.push({ kind, detail, element: String(element || "").slice(0, 80) });
  };

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const visible = (el) => {
    if (OUR_UI(el)) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const ownText = (el) => {
    let t = "";
    for (const node of el.childNodes) {
      if (node.nodeType === 3) t += node.nodeValue;
    }
    return t.replace(/\\s+/g, " ").trim();
  };

  // --- 1. The page scrolls sideways -------------------------------------
  // Almost always a defect rather than a choice, and it is the single most
  // common way a desktop layout breaks on a phone.
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 4) {
    push("page_overflow", "the page scrolls sideways at " + vw + "px wide (content is " + docW + "px)", "document");
  }

  const all = Array.from(document.body ? document.body.querySelectorAll("*") : []);
  const textEls = [];

  for (const el of all) {
    if (!visible(el)) continue;
    const text = ownText(el);
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);

    // --- 2. Text cut off by its own container --------------------------
    // Only when overflow actually hides it; a scrollable box is not a bug.
    if (text && (style.overflow === "hidden" || style.overflowX === "hidden")) {
      if (el.scrollWidth > el.clientWidth + 2 && style.textOverflow !== "ellipsis") {
        push("text_clipped", '"' + text.slice(0, 40) + '" is cut off by its container', text);
      }
    }

    // --- 3. Text too small to read -------------------------------------
    const size = parseFloat(style.fontSize);
    if (text.length > 3 && size && size < 10) {
      push("tiny_text", Math.round(size) + "px text is below what most people can read", text);
    }

    if (text.length > 2) textEls.push({ el, rect, text });
  }

  // --- 4. Interactive controls outside the viewport ----------------------
  for (const el of all) {
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const interactive = tag === "button" || tag === "a" || tag === "input" || tag === "select" || el.getAttribute("role") === "button";
    if (!interactive) continue;
    const r = el.getBoundingClientRect();
    // Horizontal only: vertical offscreen is just "below the fold", which is
    // normal. Sideways means unreachable without a scrollbar nobody expects.
    if (r.right < 0 || r.left > vw) {
      push("offscreen_control", "a control sits outside the visible page horizontally", el.textContent || tag);
    }
  }

  // --- 5. Text sitting on top of other text ------------------------------
  // Restricted hard: both must carry their OWN text, neither may contain the
  // other, and the intersection must dominate the smaller of the two. Anything
  // looser flags every badge, tooltip and decorative overlay ever built.
  for (let i = 0; i < textEls.length && issues.length < 25; i++) {
    for (let j = i + 1; j < textEls.length; j++) {
      const a = textEls[i], b = textEls[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;

      const x = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left));
      const y = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top));
      if (x <= 0 || y <= 0) continue;

      const overlap = x * y;
      const areaA = a.rect.width * a.rect.height;
      const areaB = b.rect.width * b.rect.height;
      const smaller = Math.min(areaA, areaB);
      if (smaller <= 0) continue;

      if (overlap / smaller > 0.5) {
        push(
          "text_overlap",
          '"' + a.text.slice(0, 28) + '" overlaps "' + b.text.slice(0, 28) + '"',
          a.text
        );
        break;
      }
    }
  }

  return issues;
})()`;
