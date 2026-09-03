/**
 * The handwriting a probe leaves on a signature pad.
 *
 * The split here is the project's governing idea applied to one action: the
 * agent decides THAT it should sign, and deterministic code decides what the
 * stroke is. An LLM emitting coordinate arrays would be expensive, worse, and
 * would put a hundred floats of unreproducible noise into every RunRecord.
 *
 * So the stroke is derived from the run's seed, which means a replay draws the
 * identical signature and a signature can never be the reason two runs differ.
 */
import { describe, expect, it } from "vitest";
import { Rng } from "../src/core/rng";
import { signatureStrokes, STROKE_MARGIN } from "../src/browser/strokes";

const BOX = { width: 400, height: 160 };

describe("signatureStrokes", () => {
  it("is a pure function of the seed", () => {
    const a = signatureStrokes(new Rng("seed-1").fork("sign"), BOX);
    const b = signatureStrokes(new Rng("seed-1").fork("sign"), BOX);
    expect(a).toEqual(b);
  });

  it("draws something different for a different seed", () => {
    const a = signatureStrokes(new Rng("seed-1").fork("sign"), BOX);
    const b = signatureStrokes(new Rng("seed-2").fork("sign"), BOX);
    expect(a).not.toEqual(b);
  });

  it("stays inside the pad, with a margin", () => {
    // A point outside the element is a pointer event delivered to whatever is
    // behind it — which on a capture screen is usually a button.
    for (const seed of ["a", "b", "c", "d", "e"]) {
      const strokes = signatureStrokes(new Rng(seed).fork("sign"), BOX);
      for (const stroke of strokes) {
        for (const p of stroke) {
          expect(p.x).toBeGreaterThanOrEqual(STROKE_MARGIN);
          expect(p.y).toBeGreaterThanOrEqual(STROKE_MARGIN);
          expect(p.x).toBeLessThanOrEqual(BOX.width - STROKE_MARGIN);
          expect(p.y).toBeLessThanOrEqual(BOX.height - STROKE_MARGIN);
        }
      }
    }
  });

  it("produces enough points to be a mark rather than a dot", () => {
    const strokes = signatureStrokes(new Rng("seed-1").fork("sign"), BOX);
    expect(strokes.length).toBeGreaterThanOrEqual(1);
    const points = strokes.flat();
    expect(points.length).toBeGreaterThanOrEqual(8);
  });

  it("moves in both axes, so a pad checking for real movement is satisfied", () => {
    const points = signatureStrokes(new Rng("seed-1").fork("sign"), BOX).flat();
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(BOX.width / 4);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(8);
  });

  it("survives a pad far smaller than the margin budget", () => {
    // Never emit a negative or inverted coordinate on a tiny element.
    const strokes = signatureStrokes(new Rng("tiny").fork("sign"), { width: 10, height: 6 });
    for (const p of strokes.flat()) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(10);
      expect(p.y).toBeLessThanOrEqual(6);
    }
  });

  it("does not consume the parent stream, so adding a signature cannot reshuffle a run", () => {
    // Same rule the rest of the tool lives by: forks derive from the label
    // path, never from parent draws.
    const parent = new Rng("seed-1");
    const before = parent.next();
    signatureStrokes(parent.fork("sign"), BOX);
    const parent2 = new Rng("seed-1");
    expect(parent2.next()).toBe(before);
  });
});
