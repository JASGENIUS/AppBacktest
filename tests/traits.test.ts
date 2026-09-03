/**
 * Mechanical persona traits.
 *
 * The claim these have to earn: that a "doesn't read carefully" persona is
 * genuinely less informed, rather than an expert model instructed to act
 * confused. A prompt hint is advice a model that can see the answer will
 * quietly ignore; withholding the text removes the option. So the test that
 * matters is that the model's input actually shrinks.
 */
import { describe, expect, it } from "vitest";
import { readAsMuchAs, buildUserMessage } from "../src/providers/prompt";
import { resolvePersona } from "../src/core/worldgen";
import type { DecideContext, ResolvedPersona } from "../src/core/types";

const LONG = Array.from({ length: 40 }, (_, i) => `Line ${i}: some page content here.`).join(" ");

describe("readAsMuchAs", () => {
  it("returns everything for a thorough reader", () => {
    expect(readAsMuchAs(LONG, 1)).toBe(LONG);
  });

  it("physically shortens the text for a skimmer", () => {
    const skimmed = readAsMuchAs(LONG, 0.25);
    expect(skimmed.length).toBeLessThan(LONG.length);
    expect(skimmed).toMatch(/didn't read the rest/);
  });

  it("keeps the beginning, because people skim from the top", () => {
    expect(readAsMuchAs(LONG, 0.3).startsWith("Line 0:")).toBe(true);
  });

  it("still leaves something, even at zero", () => {
    // A probe that receives an empty page cannot tell "I did not read it" from
    // "the page was blank", and would report the wrong thing.
    const none = readAsMuchAs(LONG, 0);
    expect(none.length).toBeGreaterThan(50);
    expect(none).toMatch(/didn't read the rest/);
  });

  it("marks the elision so a probe knows there was more", () => {
    expect(readAsMuchAs(LONG, 0.5)).toMatch(/…/);
  });

  it("leaves short text alone regardless of the trait", () => {
    expect(readAsMuchAs("Save", 0.1)).toBe("Save");
  });

  it("is deterministic — the same inputs give the same output", () => {
    expect(readAsMuchAs(LONG, 0.4)).toBe(readAsMuchAs(LONG, 0.4));
  });
});

describe("buildUserMessage", () => {
  const ctx = (readingTendency: number): DecideContext =>
    ({
      goal: "Do the thing",
      persona: {
        device: "desktop",
        patience: "normal",
        maxSteps: 20,
        doubleClickChance: 0,
        uploadSizeKB: 200,
        readingTendency,
        errorRecovery: 1,
        traits: [],
      } as ResolvedPersona,
      appUrl: "http://x",
      stepIndex: 0,
      maxSteps: 20,
      history: [],
      perception: {
        url: "http://x/p",
        title: "T",
        textDigest: LONG,
        elements: [{ ref: "f0:e1", role: "button", name: "Save", nth: 0 }],
      },
    }) as DecideContext;

  it("gives a skimmer materially less to work with than a thorough reader", () => {
    const thorough = buildUserMessage(ctx(1));
    const skimmer = buildUserMessage(ctx(0.2));
    expect(skimmer.length).toBeLessThan(thorough.length);
  });

  it("still lists every control — not reading is not the same as not seeing", () => {
    // Reading tendency is about prose. A person who skims still sees the
    // buttons; removing those would simulate blindness, not impatience.
    expect(buildUserMessage(ctx(0))).toContain("Save");
  });
});

describe("resolvePersona defaults", () => {
  it("defaults both traits to 1, preserving pre-existing behaviour", () => {
    const p = resolvePersona(undefined);
    expect(p.readingTendency).toBe(1);
    expect(p.errorRecovery).toBe(1);
  });

  it("clamps out-of-range values rather than trusting the config", () => {
    expect(resolvePersona({ readingTendency: 5 }).readingTendency).toBe(1);
    expect(resolvePersona({ errorRecovery: -2 }).errorRecovery).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Step budget
// ---------------------------------------------------------------------------

describe("persona.maxSteps", () => {
  it("still derives from patience when it is not given", () => {
    expect(resolvePersona({ patience: "low" }).maxSteps).toBe(12);
    expect(resolvePersona({ patience: "normal" }).maxSteps).toBe(20);
    expect(resolvePersona({ patience: "high" }).maxSteps).toBe(30);
  });

  it("takes an explicit value over the patience default", () => {
    // Patience is how readily someone gives up; depth is how many screens the
    // app makes them cross. Wayfield's capture flow needs more than 30 steps
    // and an impatient driver is still the right persona for it, so the two
    // have to be separable.
    expect(resolvePersona({ patience: "low", maxSteps: 60 }).maxSteps).toBe(60);
  });
});
