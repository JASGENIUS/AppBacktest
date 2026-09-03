/**
 * Visual / layout findings.
 *
 * A screenshot proves something looked wrong; it does not prove *what*. These
 * findings come from DOM geometry measured while the probe was on the page, so
 * each one names the two elements that overlap or the text that is cut off —
 * and the screenshot beside it is corroboration rather than the evidence.
 *
 * Grouped by (kind, route) rather than by occurrence: a header that overlaps
 * its nav on every screen is one defect seen many times, and reporting it once
 * per screen would bury everything else.
 */

import type { Finding, FindingSeverity, LayoutIssue, RunRecord } from "../core/types";
import { normalizeRoute } from "../core/state";

/** One screen showing it once could be a transient mid-animation measurement. */
const MIN_SIGHTINGS = 2;

const SEVERITY: Record<LayoutIssue["kind"], FindingSeverity> = {
  // Text on top of text is unreadable — the highest-confidence visual defect
  // there is, because it cannot be a deliberate design choice.
  text_overlap: "medium",
  text_clipped: "medium",
  page_overflow: "medium",
  offscreen_control: "high", // a control nobody can reach is a functional loss
  tiny_text: "low",
  // A chart that drew nothing is usually a data or render failure, not a
  // cosmetic one — but it is reported as a visual defect because that is what
  // was measured: the canvas is empty. What SHOULD have been on it is not
  // something this tool can know.
  blank_canvas: "medium",
};

const TITLE: Record<LayoutIssue["kind"], string> = {
  text_overlap: "Text overlaps other text",
  text_clipped: "Text is cut off by its container",
  page_overflow: "The page scrolls sideways",
  offscreen_control: "A control sits outside the visible page",
  tiny_text: "Text is too small to read comfortably",
  blank_canvas: "A canvas rendered nothing at all",
};

const EXPECTED: Record<LayoutIssue["kind"], string> = {
  text_overlap: "Text should not be drawn on top of other text at any viewport size.",
  text_clipped: "Text should wrap, truncate with an ellipsis, or its container should grow.",
  page_overflow: "A page should fit its viewport width without a horizontal scrollbar.",
  offscreen_control: "Every control should be reachable within the visible page.",
  tiny_text: "Body text below about 10px is unreadable for many people.",
  blank_canvas:
    "A canvas with an accessible name is there to show something. Nothing was painted on it.",
};

interface Group {
  kind: LayoutIssue["kind"];
  route: string;
  details: string[];
  runIds: Set<string>;
  sightings: number;
}

export function buildVisualFindings(args: {
  records: RunRecord[];
  runDirOf: (record: RunRecord) => string;
}): Finding[] {
  const groups = new Map<string, Group>();

  for (const record of args.records) {
    if (record.replayOf) continue;
    for (const step of record.steps) {
      const issues = step.perception.layout;
      if (!issues?.length) continue;
      const route = normalizeRoute(step.preUrl);

      for (const issue of issues) {
        const key = `${issue.kind}|${route}`;
        let group = groups.get(key);
        if (!group) {
          group = { kind: issue.kind, route, details: [], runIds: new Set(), sightings: 0 };
          groups.set(key, group);
        }
        group.sightings += 1;
        group.runIds.add(record.runId);
        if (!group.details.includes(issue.detail) && group.details.length < 4) {
          group.details.push(issue.detail);
        }
      }
    }
  }

  const originals = args.records.filter((r) => !r.replayOf);
  const findings: Finding[] = [];

  for (const group of groups.values()) {
    // A single sighting can be a measurement taken mid-animation, before a
    // layout settles. Requiring it twice costs nothing and removes that class
    // of false positive entirely.
    if (group.sightings < MIN_SIGHTINGS) continue;

    const occurrences = originals
      .filter((r) => group.runIds.has(r.runId))
      .map((r) => ({
        runId: r.runId,
        runDir: args.runDirOf(r),
        scenarioKey: r.scenarioKey,
        personaKey: r.personaKey,
      }));

    findings.push({
      id: `visual-${group.kind}-${hash(group.route)}`,
      category: "visual_bug",
      severity: SEVERITY[group.kind],
      // Repetition and breadth only. Nothing here is a model's aesthetic
      // opinion, so nothing here should be scored like one.
      confidence: Math.min(0.95, 0.55 + group.sightings * 0.05 + group.runIds.size * 0.05),
      title: `${TITLE[group.kind]} on ${group.route}`,
      observed:
        `On ${group.route}: ${group.details.join("; ")}. ` +
        `Seen ${group.sightings} time(s) across ${group.runIds.size} run(s).`,
      expected: EXPECTED[group.kind],
      reproduction: [`Open ${group.route}`],
      evidence: group.details,
      occurrences,
      reproducedIn: `${group.runIds.size} / ${originals.length} runs`,
      codeRefs: [],
      sourceModified: false,
    });
  }

  return findings.sort((a, b) => b.confidence - a.confidence);
}

function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).slice(0, 8);
}
