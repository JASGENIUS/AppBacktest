/**
 * Behavioural mutation (spec §9).
 *
 * Traditional fuzzing mutates program input. This mutates what a person did:
 * take a path some probe actually walked, perturb it the way a real user
 * perturbs things — clicking twice, skipping a field, going back, pasting
 * something enormous — and see whether the application still holds.
 *
 * The implementation leans on something already in the box. The fixture
 * provider resolves a decision's target by role + accessible name against live
 * perception, not by a recorded `ref`. So a mutated path is just a decision
 * list, and executing one needs no new engine: it runs through the same
 * runner, checks, evidence, findings and promote/regression machinery as
 * everything else. Mutations that reach a broken state become ordinary
 * fixtures you can lock in.
 *
 * Selection is seeded, so a mutation set is reproducible from (record, seed).
 */

import type { AgentAction, RngLike, RunRecord, StepRecord } from "../core/types";

export type MutationKind =
  | "repeat_action"
  | "omit_action"
  | "swap_adjacent"
  | "back_then_continue"
  | "empty_input"
  | "oversized_input"
  | "unicode_input"
  | "abandon_midway";

export interface Mutation {
  kind: MutationKind;
  /** What a person would say this does, for the report and the finding. */
  description: string;
  /** Run whose path this was derived from. */
  sourceRunId: string;
  /** Index in the source path that was perturbed. */
  at: number;
  /** Fixture-shaped decisions, ready to execute. */
  decisions: FixtureDecision[];
}

/** A fixture decision: like AgentAction, but targeting by role + name. */
export type FixtureDecision = Record<string, unknown>;

/** Text long enough to break naive length assumptions without being absurd. */
const OVERSIZED = "A".repeat(5000);
/** RTL override, combining marks, emoji, zero-width joiner — all legal input. */
const AWKWARD_UNICODE = "‮test́́́ 🙂‍🙃 مرحبا";

/**
 * Convert a recorded step into a fixture decision.
 *
 * Targets go through role + accessible name because a recorded `ref` is only
 * meaningful for the perception that produced it — replaying one against a
 * changed page would click whatever now happens to hold that slot.
 */
export function decisionOf(step: StepRecord): FixtureDecision | null {
  const action = step.action;
  if (action.kind === "done" || action.kind === "give_up") return null;

  const base: FixtureDecision = { kind: action.kind };

  if ("ref" in action && step.target) {
    base.ref = { role: step.target.role, nameContains: step.target.name };
  } else if ("ref" in action) {
    // No recorded identity to aim at; the step cannot be replayed by name.
    return null;
  }

  if (action.kind === "type") {
    base.text = action.text;
    if (action.pressEnter) base.pressEnter = true;
  }
  if (action.kind === "select") base.value = action.value;
  if (action.kind === "navigate") base.url = action.url;
  if (action.kind === "press") base.key = action.key;
  if (action.kind === "scroll") base.direction = action.direction;
  if (action.kind === "wait") base.ms = action.ms;

  return base;
}

/** The replayable spine of a run: decisions plus where they came from. */
export function pathOf(record: RunRecord): { decisions: FixtureDecision[]; steps: StepRecord[] } {
  const decisions: FixtureDecision[] = [];
  const steps: StepRecord[] = [];
  for (const step of record.steps) {
    const d = decisionOf(step);
    if (!d) continue;
    decisions.push(d);
    steps.push(step);
  }
  return { decisions, steps };
}

const label = (step: StepRecord): string =>
  step.target?.name ? `"${step.target.name}"` : step.action.kind;

/** Actions that plausibly commit something, and so are worth double-firing. */
function isCommitting(step: StepRecord): boolean {
  if (step.action.kind !== "click") return false;
  const name = (step.target?.name ?? "").toLowerCase();
  return /save|submit|upload|confirm|pay|send|create|add|apply|place|book|order|delete/.test(name);
}

function isTyping(step: StepRecord): boolean {
  return step.action.kind === "type";
}

/**
 * Every mutation this path admits.
 *
 * Returned unfiltered and unordered so the caller can rank them; `selectMutations`
 * does the seeded picking. Keeping generation separate from selection means the
 * full space is inspectable and testable without a PRNG in the way.
 */
export function generateMutations(record: RunRecord): Mutation[] {
  const { decisions, steps } = pathOf(record);
  const out: Mutation[] = [];
  if (decisions.length === 0) return out;

  const make = (
    kind: MutationKind,
    at: number,
    description: string,
    next: FixtureDecision[],
  ): void => {
    out.push({ kind, description, sourceRunId: record.runId, at, decisions: next });
  };

  for (let i = 0; i < decisions.length; i++) {
    const step = steps[i]!;
    const d = decisions[i]!;

    // Impatience: the same commit fired twice with nothing between. This is
    // the double-submit class, induced rather than planted.
    if (isCommitting(step)) {
      make(
        "repeat_action",
        i,
        `presses ${label(step)} twice in a row, the way an impatient person does when nothing seems to happen`,
        [...decisions.slice(0, i + 1), { ...d }, ...decisions.slice(i + 1)],
      );
    }

    // Skipping: people miss fields, especially optional-looking ones.
    if (decisions.length > 1) {
      make(
        "omit_action",
        i,
        `skips ${label(step)} entirely and carries on`,
        [...decisions.slice(0, i), ...decisions.slice(i + 1)],
      );
    }

    // Order: forms are often filled out of order, and validation frequently
    // assumes the order the designer had in mind.
    if (i + 1 < decisions.length) {
      const swapped = [...decisions];
      swapped[i] = decisions[i + 1]!;
      swapped[i + 1] = d;
      make("swap_adjacent", i, `does ${label(steps[i + 1]!)} before ${label(step)}`, swapped);
    }

    // Browser navigation mid-flow — the single most under-tested control on
    // any web application.
    make(
      "back_then_continue",
      i,
      `goes back after ${label(step)}, then continues the flow from there`,
      [...decisions.slice(0, i + 1), { kind: "back" }, ...decisions.slice(i + 1)],
    );

    if (isTyping(step)) {
      const withText = (text: string): FixtureDecision[] => {
        const copy = [...decisions];
        copy[i] = { ...d, text };
        return copy;
      };
      make("empty_input", i, `leaves ${label(step)} blank and submits anyway`, withText(""));
      make(
        "oversized_input",
        i,
        `pastes 5,000 characters into ${label(step)}`,
        withText(OVERSIZED),
      );
      make(
        "unicode_input",
        i,
        `types right-to-left marks, combining accents and emoji into ${label(step)}`,
        withText(AWKWARD_UNICODE),
      );
    }

    // Walking away part-way through. Only interesting before the end.
    if (i > 0 && i < decisions.length - 1) {
      make(
        "abandon_midway",
        i,
        `abandons the task straight after ${label(step)}`,
        decisions.slice(0, i + 1),
      );
    }
  }

  return out;
}

/**
 * Pick a spread of mutations, seeded.
 *
 * Takes at most one of each kind before repeating any, because ten variations
 * of "click twice" explore far less than one of each of ten kinds — the point
 * is coverage of *behaviour*, not volume.
 */
export function selectMutations(all: Mutation[], rng: RngLike, limit: number): Mutation[] {
  const byKind = new Map<MutationKind, Mutation[]>();
  for (const m of all) {
    if (!byKind.has(m.kind)) byKind.set(m.kind, []);
    byKind.get(m.kind)!.push(m);
  }

  // Deterministic kind order, then a seeded pick within each kind.
  const kinds = [...byKind.keys()].sort();
  const picked: Mutation[] = [];
  let round = 0;

  while (picked.length < limit) {
    let addedThisRound = false;
    for (const kind of kinds) {
      if (picked.length >= limit) break;
      const pool = byKind.get(kind)!;
      if (round >= pool.length) continue;
      const idx = rng.fork(`${kind}:${round}`).int(0, pool.length - 1);
      const candidate = pool[idx] ?? pool[round]!;
      if (!picked.includes(candidate)) {
        picked.push(candidate);
        addedThisRound = true;
      }
    }
    if (!addedThisRound) break;
    round += 1;
  }

  return picked;
}

/** Fixture-file shape the provider expects. */
export function toFixture(mutation: Mutation): { decisions: FixtureDecision[] } {
  // A mutated path has to end somehow; without this the probe would run to its
  // step budget and the run would read as "ran out of patience" rather than
  // "finished, and here is what the state looks like".
  return {
    decisions: [
      ...mutation.decisions,
      { kind: "done", outcome: "unsure", summary: `mutation: ${mutation.description}` },
    ],
  };
}

export function describeMutation(m: Mutation): string {
  return `${m.kind} @${m.at} — ${m.description}`;
}

export type { AgentAction };
