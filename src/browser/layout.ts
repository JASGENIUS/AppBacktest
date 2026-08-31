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

  const CLIPS = (o) => o === "hidden" || o === "clip" || o === "scroll" || o === "auto";

  /**
   * Visible to a PERSON, which is not the same as visible to getComputedStyle.
   *
   * Two patterns fooled the first version of this, both found by running it
   * against a real site: a collapsed accordion leaves its answer at full
   * height inside a zero-height overflow:hidden parent, and a screen-reader
   * skip link is a 1px box with everything clipped away. Both measure
   * perfectly fine on their own element and neither renders a single pixel.
   */
  const visible = (el) => {
    if (OUR_UI(el)) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;

    // The visually-hidden idiom. Assistive tech reads it, nobody sees it, and
    // reporting it as a layout defect punishes an accessibility good deed.
    if (r.width <= 1 || r.height <= 1) return false;
    if (s.clip === "rect(0px, 0px, 0px, 0px)") return false;
    if (s.clipPath === "inset(50%)") return false;

    // Clipped away by an ANCESTOR rather than by itself.
    let p = el.parentElement, depth = 0;
    while (p && p !== document.documentElement && depth++ < 40) {
      const ps = getComputedStyle(p);
      if (CLIPS(ps.overflowX) || CLIPS(ps.overflowY)) {
        const pr = p.getBoundingClientRect();
        if (Math.min(r.right, pr.right) - Math.max(r.left, pr.left) <= 0) return false;
        if (Math.min(r.bottom, pr.bottom) - Math.max(r.top, pr.top) <= 0) return false;
      }
      p = p.parentElement;
    }
    return true;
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

    // Is this text riding on a deliberate LAYER — a sticky header, a mobile
    // drawer, a fixed action bar? Such a thing sitting over page content is
    // the entire point of it, not a defect.
    let layered = false;
    // A rotated or skewed element is not described by its bounding box: the
    // box is the axis-aligned hull, so a stamp tilted 8 degrees claims space
    // it does not occupy and appears to collide with its neighbours. Geometry
    // is the whole method here, so where the geometry stops being faithful
    // the detector has to stop too.
    let skewed = false;
    for (let a = el, d = 0; a && d < 40; a = a.parentElement, d++) {
      const as = getComputedStyle(a);
      if (as.position === "fixed" || as.position === "sticky") layered = true;
      const m = as.transform;
      if (m && m !== "none") {
        // DOMMatrix rather than a regex: this whole audit is a template
        // literal, so a backslash class in here silently loses a level of
        // escaping and the pattern quietly matches nothing.
        try {
          const dm = new DOMMatrix(m);
          if (Math.abs(dm.b) > 0.001 || Math.abs(dm.c) > 0.001) skewed = true;
        } catch (e) { /* unparseable transform: treat as upright */ }
      }
      if (layered && skewed) break;
    }
    if (skewed) continue;

    if (text.length > 2) textEls.push({ el, rect, text, layered });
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
      // One floating layer over ordinary content is intentional. Two texts
      // inside the SAME layer colliding is still a real defect, so this only
      // skips the mixed case.
      if (a.layered !== b.layered) continue;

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
