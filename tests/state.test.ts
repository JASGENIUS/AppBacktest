/**
 * Semantic state identity.
 *
 * Two failure modes matter and they pull in opposite directions:
 *
 *   too strict  -> every list row and every record id mints a new state, the
 *                  graph grows without bound, nothing is ever revisited, and
 *                  coverage can never be reported
 *   too loose   -> genuinely different screens collapse together, and the
 *                  engine believes it has explored places it never visited
 *
 * Both directions are asserted here, because a key that only collapses is as
 * broken as one that never does.
 */
import { describe, expect, it } from "vitest";
import { normalizeRoute, normalizeControlName, stateSignature } from "../src/core/state";

const el = (role: string, name: string) => ({ role, name });
const idOf = (url: string, elements: Array<{ role: string; name: string }>, modalOpen?: string) =>
  stateSignature({ url, elements, ...(modalOpen ? { modalOpen } : {}) }).id;

describe("normalizeRoute", () => {
  it("collapses id-shaped path segments", () => {
    expect(normalizeRoute("http://x/loads/38419")).toBe("/loads/:id");
    expect(normalizeRoute("http://x/u/550e8400-e29b-41d4-a716-446655440000/edit")).toBe(
      "/u/:id/edit",
    );
    expect(normalizeRoute("http://x/o/507f1f77bcf86cd799439011")).toBe("/o/:id");
  });

  it("keeps meaningful segments that merely contain letters and digits", () => {
    // "v2" and "step1" are structure, not identity — collapsing them would
    // merge genuinely different screens.
    expect(normalizeRoute("http://x/api/v2/pricing")).toBe("/api/v2/pricing");
    expect(normalizeRoute("http://x/onboarding/step1")).toBe("/onboarding/step1");
  });

  it("keeps query values, because a tab is a different screen", () => {
    expect(normalizeRoute("http://x/settings?tab=billing")).toBe("/settings?tab=billing");
    expect(normalizeRoute("http://x/settings?tab=billing")).not.toBe(
      normalizeRoute("http://x/settings?tab=profile"),
    );
  });

  it("ignores query order but collapses id-shaped query values", () => {
    expect(normalizeRoute("http://x/s?b=2&a=1")).toBe(normalizeRoute("http://x/s?a=1&b=2"));
    expect(normalizeRoute("http://x/s?ref=99182734")).toBe("/s?ref=:id");
  });

  it("returns the input unchanged when it is not a URL", () => {
    expect(normalizeRoute("not a url")).toBe("not a url");
  });
});

describe("normalizeControlName", () => {
  it("collapses digits so list rows are one control", () => {
    expect(normalizeControlName("Load #38419")).toBe("load #");
    expect(normalizeControlName("Load #38419")).toBe(normalizeControlName("Load #99999"));
  });

  it("normalizes case and whitespace", () => {
    expect(normalizeControlName("  Upload   POD ")).toBe("upload pod");
  });

  it("still separates genuinely different controls", () => {
    expect(normalizeControlName("Save")).not.toBe(normalizeControlName("Cancel"));
  });
});

describe("stateSignature", () => {
  const listPage = (rows: number) =>
    Array.from({ length: rows }, (_, i) => el("link", `Load #${1000 + i}`));

  it("gives a list the same identity regardless of how many rows it renders", () => {
    // The single most important property. Without it, a data-driven list mints
    // a fresh state on every run and coverage is meaningless.
    expect(idOf("http://x/loads", listPage(10))).toBe(idOf("http://x/loads", listPage(11)));
  });

  it("gives two different records the same detail-page identity", () => {
    const detail = [el("button", "Upload POD"), el("textbox", "Delivery notes")];
    expect(idOf("http://x/loads/38419", detail)).toBe(idOf("http://x/loads/77777", detail));
  });

  it("separates screens whose controls actually differ", () => {
    expect(idOf("http://x/loads", [el("button", "Upload POD")])).not.toBe(
      idOf("http://x/loads", [el("button", "Delete load")]),
    );
  });

  it("separates the same route with a modal open", () => {
    const base = [el("button", "Add note")];
    expect(idOf("http://x/new", base)).not.toBe(idOf("http://x/new", base, "Add a note"));
  });

  it("is order-independent, since perception order is not state", () => {
    const a = [el("button", "Save"), el("link", "Home")];
    const b = [el("link", "Home"), el("button", "Save")];
    expect(idOf("http://x/p", a)).toBe(idOf("http://x/p", b));
  });

  it("treats a repeated control as one control", () => {
    const one = [el("button", "Delete")];
    const many = [el("button", "Delete"), el("button", "Delete"), el("button", "Delete")];
    expect(idOf("http://x/p", one)).toBe(idOf("http://x/p", many));
  });

  it("distinguishes the same control name under a different role", () => {
    expect(idOf("http://x/p", [el("button", "Search")])).not.toBe(
      idOf("http://x/p", [el("textbox", "Search")]),
    );
  });

  it("exposes a readable route and sorted controls, not just a hash", () => {
    const sig = stateSignature({
      url: "http://x/loads/1",
      elements: [el("link", "B"), el("button", "A")],
    });
    expect(sig.route).toBe("/loads/:id");
    expect(sig.controls).toEqual(["button|a", "link|b"]);
  });
});

describe("data labels vs structural controls", () => {
  it("collapses composed data rows so a list is one control", () => {
    const list = (rows: string[]) =>
      stateSignature({
        url: "http://x/loads",
        elements: [
          el("button", "New load"),
          ...rows.map((r) => el("link", r)),
        ],
      });
    const a = list(["Load #1 — Gary, IN → Fort Wayne, IN (assigned)"]);
    const b = list([
      "Load #2 — Toledo, OH → Columbus, OH (delivered)",
      "Load #3 — Reno, NV → Provo, UT (assigned)",
    ]);
    expect(a.id).toBe(b.id);
    expect(a.controls).toEqual(["button|new load", "link|*"]);
  });

  it("keeps ordinary labels intact, including multi-word ones", () => {
    // Over-collapsing is the opposite failure: real screens merging together.
    const sig = stateSignature({
      url: "http://x/p",
      elements: [el("button", "Sign in with Google"), el("button", "Save")],
    });
    expect(sig.controls).toEqual(["button|save", "button|sign in with google"]);
  });
});
