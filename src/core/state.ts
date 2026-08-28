/**
 * Semantic application-state identity.
 *
 * The state graph lives or dies on this function. Two screens that a person
 * would call "the same place" must produce the same id, and two screens they
 * would call different must not.
 *
 * `perceptionDigest` (engine/runner) already hashes url + every element with
 * its `nth`, which is exactly right for "did anything at all change?" and
 * exactly wrong here: `/users/123` and `/users/456` would be different states,
 * and a list rendering 10 rows would differ from the same list rendering 11.
 * A graph keyed that way grows without bound and can never report coverage,
 * because nothing is ever revisited.
 *
 * So this key is deliberately coarse in three specific ways:
 *
 *   1. Route identifiers are collapsed  (/loads/38419 -> /loads/:id)
 *   2. Digits inside control names are collapsed  ("Load #38419" -> "load #")
 *   3. Controls are deduplicated and sorted, and positional `nth` is dropped
 *
 * (2) and (3) together are what stop a data-driven list from minting a new
 * state per row. A page listing ten loads and a page listing eleven are the
 * same *state*; what differs is content, and content is not structure.
 */

import { sha256, stableStringify } from "./hash";

export interface StateSignature {
  /** Path with volatile segments normalized. Query keys kept, id-ish values collapsed. */
  route: string;
  /** Sorted, deduplicated `role|name` pairs. Names normalized. */
  controls: string[];
  /** Accessible name of an open modal, when one was showing. */
  modal?: string;
  /** sha256 over the above — the node id in the state graph. */
  id: string;
}

/** Looks like an identifier rather than a meaningful path segment. */
function isVolatileSegment(seg: string): boolean {
  if (/^\d+$/.test(seg)) return true; // 38419
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true; // uuid
  if (/^[0-9a-f]{16,}$/i.test(seg)) return true; // long hex / object id
  // Mixed alphanumeric with several digits: nanoid/cuid-style keys.
  if (seg.length >= 8 && /\d/.test(seg) && /[a-z]/i.test(seg) && (seg.match(/\d/g)?.length ?? 0) >= 3) {
    return true;
  }
  return false;
}

/**
 * Normalize a URL to a route.
 *
 * Query strings are kept — `?tab=billing` genuinely is a different screen from
 * `?tab=profile`, so dropping them would merge states a user experiences as
 * distinct. Only id-shaped query *values* collapse, for the same reason path
 * ids do.
 */
export function normalizeRoute(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  const path =
    url.pathname
      .split("/")
      .map((seg) => (isVolatileSegment(seg) ? ":id" : seg))
      .join("/") || "/";

  const params = [...url.searchParams.entries()]
    .map(([k, v]) => [k, isVolatileSegment(v) ? ":id" : v] as const)
    .sort(([a], [b]) => a.localeCompare(b)); // query order is not state

  const query = params.length
    ? `?${params.map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join("&")}`
    : "";

  return `${path}${query}`;
}

/**
 * Does this control's label carry *data* rather than *structure*?
 *
 * "Save", "New load" and "Upload POD" are structure: they exist because of how
 * the application is built, so they belong to state identity. "Load #38419 —
 * Gary, IN → Fort Wayne, IN (assigned)" is a row of data that happens to be
 * clickable; it exists because of what is in the database today.
 *
 * Digit collapsing alone does not catch the second kind — the city names still
 * differ — so two runs against a list with different rows would mint two
 * states, and on any real application coverage would never converge. That is
 * the failure this predicate exists to prevent.
 *
 * The tradeoff is deliberate: a genuinely important long label collapses to
 * `*`. That costs little, because a state is still distinguished by its route
 * and its remaining controls, whereas graph explosion costs everything.
 */
function isDataLabel(normalized: string): boolean {
  // Composed labels: "A — B → C", "Name · Status", "Item, detail, detail".
  if (/[—–→·•|]/.test(normalized)) return true;
  if ((normalized.match(/,/g)?.length ?? 0) >= 2) return true;
  return normalized.length > 28;
}

export function normalizeControlName(name: string): string {
  return (name || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    // Absorb a leading "#" into the collapse so "Load #38419" reads as
    // "load #" rather than "load ##" — these names surface in the graph and
    // in reports, so legibility is worth one extra character class.
    .replace(/#?\d+/g, "#")
    .trim()
    .slice(0, 60); // long names are usually inlined content, not identity
}

/**
 * The identity of one control, as it appears in StateSignature.controls.
 * Exported so the graph marks the SAME key as explored that the signature
 * recorded — duplicating this normalization is how a frontier ends up
 * permanently claiming a control was never activated.
 */
export function controlKey(role: string, name: string): string {
  const n = normalizeControlName(name);
  return `${role}|${isDataLabel(n) ? "*" : n}`;
}

export interface SignatureInput {
  url: string;
  elements: Array<{ role: string; name: string }>;
  modalOpen?: string;
}

export function stateSignature(input: SignatureInput): StateSignature {
  const route = normalizeRoute(input.url);

  // Data-bearing labels collapse to `*`, so a list of twenty different rows
  // contributes one control rather than twenty. Combined with the Set, this is
  // what keeps the same screen recognisable across runs with different data.
  const controls = [...new Set(input.elements.map((e) => controlKey(e.role, e.name)))].sort();

  const modal = input.modalOpen ? normalizeControlName(input.modalOpen) : undefined;

  return {
    route,
    controls,
    ...(modal ? { modal } : {}),
    id: sha256(stableStringify({ route, controls, modal: modal ?? null })).slice(0, 16),
  };
}

/** Human-readable label for reports and graph rendering. */
export function describeState(sig: StateSignature): string {
  return sig.modal ? `${sig.route} [modal: ${sig.modal}]` : sig.route;
}
