/**
 * Shared decision-context building. Every LLM provider renders the SAME
 * persona/goal/history/perception context — providers differ only in
 * transport and output constraining, never in what the agent gets to see.
 */
import type { AgentAction, DecideContext, HistoryEntry, PerceivedElement } from "../core/types";

// Compact-context truncation bounds (history is one-liners by contract).
const TYPED_TEXT_MAX = 60;
const ERROR_MAX = 160;
const FEEDBACK_ITEM_MAX = 120;
const VALUE_MAX = 80;
const OPTIONS_MAX = 300;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function describeAction(action: AgentAction): string {
  switch (action.kind) {
    case "navigate":
      return `navigate ${action.url}`;
    case "click":
      return `click ${action.ref}`;
    case "type":
      return `type ${action.ref} "${truncate(action.text, TYPED_TEXT_MAX)}"${action.pressEnter ? " +Enter" : ""}`;
    case "select":
      return `select ${action.ref} = ${action.value}`;
    case "upload":
      return `upload ${action.ref}`;
    case "draw":
      return `draw ${action.ref}`;
    case "drag":
      return `drag ${action.ref} -> ${action.toRef}`;
    case "press":
      return `press ${action.key}`;
    case "scroll":
      return `scroll ${action.direction}`;
    case "back":
      return "back";
    case "wait":
      return `wait ${action.ms}ms`;
    case "done":
      return `done (${action.outcome})`;
    case "give_up":
      return "give_up";
  }
}

export function historyLine(entry: HistoryEntry): string {
  const status = entry.ok ? "ok" : `error: ${truncate(entry.error ?? "unknown", ERROR_MAX)}`;
  let line = `#${entry.index} ${describeAction(entry.action)} -> ${status}, url=${entry.urlAfter}`;
  if (entry.feedback && entry.feedback.length > 0) {
    line += `, saw: ${entry.feedback.map((f) => truncate(f, FEEDBACK_ITEM_MAX)).join("; ")}`;
  }
  return line;
}

export function elementLine(el: PerceivedElement): string {
  const annotations: string[] = [];
  if (el.value !== undefined) annotations.push(`value="${truncate(el.value, VALUE_MAX)}"`);
  if (el.disabled) annotations.push("disabled");
  if (el.selected === true) annotations.push("SELECTED");
  else if (el.selected === false) annotations.push("not selected");
  if (el.occluded) annotations.push("COVERED - behind an overlay, cannot be clicked yet");
  if (el.options && el.options.length > 0) {
    const opts = el.options
      .map((o) => (o.value === o.label ? o.value : `${o.value} (${o.label})`))
      .join(", ");
    annotations.push(`options: ${truncate(opts, OPTIONS_MAX)}`);
  }
  const suffix = annotations.length > 0 ? ` | ${annotations.join(" | ")}` : "";
  return `${el.ref} | ${el.role} | ${el.name}${suffix}`;
}

export function buildSystemPrompt(ctx: DecideContext): string {
  const traits = ctx.persona.traits.length > 0 ? ctx.persona.traits.join(", ") : "none";
  const actionsLeft = ctx.maxSteps - ctx.stepIndex;
  return (
    `You are simulating a real person using a web application. ` +
    `Persona: ${ctx.persona.device}, patience ${ctx.persona.patience}, traits: ${traits}. ` +
    `Your goal: ${ctx.goal}. ` +
    `You are NOT testing the site; behave like a normal user trying to get this done. ` +
    `One action per turn. Interact only with elements listed in the perception, by their ref. ` +
    `An element marked COVERED sits behind an open dialog or overlay — finish or dismiss ` +
    `that dialog first (its own buttons are clickable) instead of trying to click through it. ` +
    `A control you need may not be on screen yet — fields often live behind a button that opens ` +
    `a dialog or reveals a section, so try the relevant elements before concluding something is missing. ` +
    `When you believe the goal is complete use done (outcome success, or unsure if you could not confirm); ` +
    `use give_up only once you have actually tried the plausible options. You have ${actionsLeft} actions left.`
  );
}

/**
 * Give the model only as much page text as this person would actually read.
 *
 * This is the difference between a simulated user and an expert pretending to
 * be one. A prompt saying "you don't read carefully" is advice a model with the
 * full text can simply ignore — and usually does, because it can see the
 * answer. Removing the text removes the option.
 *
 * People skim from the top, so the kept portion is the beginning; and the
 * elision is marked, because a probe should be able to tell that there was more
 * on the page rather than concluding the page was empty.
 */
export function readAsMuchAs(digest: string, readingTendency: number): string {
  if (readingTendency >= 1 || !digest) return digest;
  const fraction = Math.max(0, Math.min(1, readingTendency));
  // Even the most impatient person takes in the first line or so.
  const keep = Math.max(80, Math.floor(digest.length * fraction));
  if (keep >= digest.length) return digest;
  return `${digest.slice(0, keep).trimEnd()}… (didn't read the rest)`;
}

export function buildUserMessage(ctx: DecideContext): string {
  const lines: string[] = [];
  for (const entry of ctx.history) lines.push(historyLine(entry));
  if (ctx.history.length > 0) lines.push("");
  lines.push("CURRENT PAGE:");
  lines.push(`url: ${ctx.perception.url}`);
  lines.push(`title: ${ctx.perception.title}`);
  if (ctx.perception.modalOpen !== undefined) {
    lines.push(`modal open: ${ctx.perception.modalOpen}`);
  }
  // Without this a virtualised list looks like a list of twenty things, and
  // the probe concludes the row it wants does not exist.
  for (const m of ctx.perception.moreContent ?? []) {
    lines.push(`more below: ${m.name} is showing about 1/${Math.round(m.hiddenRatio)} of its content — scroll to see the rest`);
  }
  lines.push(readAsMuchAs(ctx.perception.textDigest, ctx.persona.readingTendency ?? 1));
  lines.push("ELEMENTS:");
  for (const el of ctx.perception.elements) lines.push(elementLine(el));
  return lines.join("\n");
}

/**
 * The closed vocabulary, spelled out for providers without schema-forced tool
 * calls (openai-compatible endpoints). parseAction remains the hard gate —
 * this text is guidance, the zod schema is law.
 */
export const ACTION_VOCABULARY = `Respond with exactly ONE JSON object and nothing else — no prose, no markdown fences, no reasoning. Valid actions:
{"kind":"navigate","url":"/path"}            go to a URL (same origin only)
{"kind":"click","ref":"f0:e1"}
{"kind":"type","ref":"f0:e1","text":"...","pressEnter":false}
{"kind":"select","ref":"f0:e1","value":"..."}
{"kind":"upload","ref":"f0:e1"}              choose a file via that element
{"kind":"draw","ref":"f0:e1"}                sign / draw on a "canvas" element
{"kind":"drag","ref":"f0:e1","toRef":"f0:e2"}  drag the first element onto the second
{"kind":"press","key":"Escape"}              keys: Escape, Enter, Tab, ArrowDown, ArrowUp
{"kind":"scroll","direction":"down"}         or "up"
{"kind":"back"}
{"kind":"wait","ms":500}                     max 2000
{"kind":"done","outcome":"success","summary":"..."}   outcome: "success" or "unsure"
{"kind":"give_up","reason":"..."}`;
