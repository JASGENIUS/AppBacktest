/**
 * The handwriting a probe leaves on a signature pad.
 *
 * The tool's governing split, applied to one action: the agent decides THAT it
 * should sign, and this decides what the stroke is. Asking an LLM for
 * coordinates would cost tokens, draw worse, and bury a hundred floats of
 * unreproducible noise in every RunRecord — and a replay that redraws a
 * different signature is a replay that cannot prove anything.
 *
 * So the mark is a pure function of the run's seed. Two runs of one seed sign
 * identically, and a signature can never be the reason they diverged.
 */

import type { RngLike } from "../core/types";

export interface Point {
  x: number;
  y: number;
}

/** A signature is one or more strokes; each is a pen-down..pen-up path. */
export type Stroke = Point[];

/**
 * Kept clear of every edge. A pointer event a fraction outside the element
 * lands on whatever is behind it, and on a capture screen that is usually a
 * button — so an off-by-one here would not fail, it would click something.
 */
export const STROKE_MARGIN = 6;

/** Samples per stroke. Enough for a pad that ignores a two-point "line". */
const POINTS_PER_STROKE = 14;

/**
 * A seeded scribble sized to the pad.
 *
 * Shape is a damped sine swept left to right with a seeded wobble — it is not
 * trying to look like anybody's name, only to be an unbroken multi-point path
 * with real movement in both axes, which is what a pad checks for before it
 * calls itself inked.
 */
export function signatureStrokes(rng: RngLike, box: { width: number; height: number }): Stroke[] {
  // On a pad smaller than the margins, collapse to whatever room exists rather
  // than emitting an inverted range. Rare, but a negative coordinate is a
  // pointer event outside the element.
  const margin = Math.min(STROKE_MARGIN, Math.floor(Math.min(box.width, box.height) / 4));
  const left = margin;
  const right = Math.max(left, box.width - margin);
  const top = margin;
  const bottom = Math.max(top, box.height - margin);
  const midY = (top + bottom) / 2;
  const amplitude = (bottom - top) / 2;

  const strokeCount = rng.int(1, 2);
  const phase = rng.next() * Math.PI * 2;
  const frequency = 2 + rng.next() * 2;

  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const strokes: Stroke[] = [];

  for (let s = 0; s < strokeCount; s++) {
    // Later strokes are shorter and sit higher — a cross or a flourish rather
    // than the same sweep drawn twice.
    const startFrac = s === 0 ? 0 : 0.25 + rng.next() * 0.2;
    const endFrac = s === 0 ? 1 : startFrac + 0.3;
    const lift = s === 0 ? 0 : -amplitude * (0.3 + rng.next() * 0.3);
    const jitter = rng.next() * 0.4 + 0.8;

    const stroke: Stroke = [];
    for (let i = 0; i < POINTS_PER_STROKE; i++) {
      const t = i / (POINTS_PER_STROKE - 1);
      const frac = startFrac + (endFrac - startFrac) * t;
      const x = left + (right - left) * Math.min(1, frac);
      // Damped so the mark settles rather than ending mid-swing.
      const decay = 1 - 0.35 * t;
      const y = midY + lift + Math.sin(phase + frac * frequency * Math.PI) * amplitude * 0.7 * decay * jitter;
      stroke.push({
        x: Math.round(clamp(x, left, right) * 100) / 100,
        y: Math.round(clamp(y, top, bottom) * 100) / 100,
      });
    }
    strokes.push(stroke);
  }
  return strokes;
}
