/**
 * Environmental chaos.
 *
 * The property that matters most is reproducibility. A finding that only
 * happens sometimes is not one you can hand to a developer, so a chaos decision
 * must be a pure function of (seed, rule, request identity), and a replay must
 * be able to force the identical conditions with no dice at all.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAOS,
  decideChaos,
  forcedDecisionFor,
  matchesPattern,
  summarizeChaos,
  type ChaosConfig,
  type ChaosEvent,
} from "../src/chaos";
import { Rng } from "../src/core/rng";

const req = (url: string, ordinal = 0, method = "GET") => ({ url, method, ordinal });

const delayRule: ChaosConfig = {
  enabled: true,
  rules: [{ match: "/api/", effect: "delay", delayMs: 2500 }],
};

describe("matchesPattern", () => {
  it("matches a bare substring anywhere in the url", () => {
    expect(matchesPattern("http://x/api/loads", "/api/")).toBe(true);
    expect(matchesPattern("http://x/static/app.js", "/api/")).toBe(false);
  });

  it("supports a star glob", () => {
    expect(matchesPattern("http://x/api/v2/loads", "/api/*/loads")).toBe(true);
    expect(matchesPattern("http://x/api/v2/users", "/api/*/loads")).toBe(false);
  });

  it("does not let regex metacharacters in a pattern run wild", () => {
    // These live in hand-written YAML. A pattern that accidentally behaved as
    // a regex would match things the author never intended, and injected
    // latency is close to invisible when it is wrong.
    expect(matchesPattern("http://x/aXb", "a.b")).toBe(false);
    expect(matchesPattern("http://x/a.b", "a.b")).toBe(true);
  });
});

describe("decideChaos", () => {
  it("does nothing when disabled", () => {
    expect(decideChaos(DEFAULT_CHAOS, new Rng("s"), req("http://x/api/a"))).toBeNull();
    expect(
      decideChaos({ ...delayRule, enabled: false }, new Rng("s"), req("http://x/api/a")),
    ).toBeNull();
  });

  it("applies a matching rule and describes what it did", () => {
    const d = decideChaos(delayRule, new Rng("s"), req("http://x/api/loads"));
    expect(d?.effect).toBe("delay");
    expect(d?.detail).toBe("held 2500ms");
  });

  it("leaves non-matching requests alone", () => {
    expect(decideChaos(delayRule, new Rng("s"), req("http://x/style.css"))).toBeNull();
  });

  it("honours a method filter", () => {
    const postOnly: ChaosConfig = {
      enabled: true,
      rules: [{ match: "/api/", effect: "fail", methods: ["POST"] }],
    };
    expect(decideChaos(postOnly, new Rng("s"), req("http://x/api/a", 0, "GET"))).toBeNull();
    expect(decideChaos(postOnly, new Rng("s"), req("http://x/api/a", 0, "POST"))).not.toBeNull();
  });

  it("is reproducible for the same seed and request", () => {
    const half: ChaosConfig = {
      enabled: true,
      rules: [{ match: "/api/", effect: "fail", probability: 0.5 }],
    };
    const once = () =>
      Array.from({ length: 20 }, (_, i) =>
        decideChaos(half, new Rng("seed-A"), req("http://x/api/a", i)) ? 1 : 0,
      );
    expect(once()).toEqual(once());
  });

  it("keys on request ordinal, so an unrelated earlier request cannot reshuffle later ones", () => {
    // If decisions came from a free-running counter, inserting one request at
    // the start would change every decision after it, and a seed would stop
    // meaning the same thing across code changes.
    const half: ChaosConfig = {
      enabled: true,
      rules: [{ match: "/api/", effect: "fail", probability: 0.5 }],
    };
    const at = (ordinal: number) =>
      !!decideChaos(half, new Rng("seed-B"), req("http://x/api/thing", ordinal));
    const first = [5, 6, 7].map(at);
    const second = [5, 6, 7].map(at);
    expect(first).toEqual(second);
  });

  it("uses the first matching rule, so order is meaningful", () => {
    const config: ChaosConfig = {
      enabled: true,
      rules: [
        { match: "/api/", effect: "status", status: 503 },
        { match: "/api/", effect: "delay", delayMs: 100 },
      ],
    };
    expect(decideChaos(config, new Rng("s"), req("http://x/api/a"))?.effect).toBe("status");
  });
});

describe("forcedDecisionFor (replay)", () => {
  const events: ChaosEvent[] = [
    { url: "http://x/api/a", method: "POST", effect: "delay", detail: "held 2500ms", seq: 3 },
  ];

  it("reproduces the recorded effect at the recorded position", () => {
    const d = forcedDecisionFor(events, 3);
    expect(d?.effect).toBe("delay");
    expect(d?.rule.delayMs).toBe(2500);
  });

  it("fires for nothing else", () => {
    // Applying a recorded delay to whatever request happens to occupy that
    // slot would inject latency where it never occurred, and then call the
    // result a reproduction.
    expect(forcedDecisionFor(events, 2)).toBeNull();
    expect(forcedDecisionFor(events, 4)).toBeNull();
  });

  it("recovers an injected status code", () => {
    const d = forcedDecisionFor(
      [{ url: "u", method: "GET", effect: "status", detail: "returned 503", seq: 0 }],
      0,
    );
    expect(d?.rule.status).toBe(503);
  });
});

describe("summarizeChaos", () => {
  it("groups by effect and says nothing when nothing was injected", () => {
    expect(summarizeChaos([])).toBe("");
    expect(
      summarizeChaos([
        { url: "a", method: "GET", effect: "delay", detail: "", seq: 0 },
        { url: "b", method: "GET", effect: "delay", detail: "", seq: 1 },
        { url: "c", method: "GET", effect: "fail", detail: "", seq: 2 },
      ]),
    ).toBe("2× delay, 1× fail");
  });
});
