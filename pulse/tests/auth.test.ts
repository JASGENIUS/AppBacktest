import { describe, expect, it } from "vitest";
import {
  SESSION_TTL_SECONDS,
  accessKeyMatches,
  createSessionToken,
  readCookie,
  sameOrigin,
  verifySessionToken,
} from "@/lib/auth";

const SECRET = "a".repeat(64);

describe("access key", () => {
  it("matches only the exact key", () => {
    expect(accessKeyMatches("correct-horse", "correct-horse")).toBe(true);
    expect(accessKeyMatches("correct-hors", "correct-horse")).toBe(false);
    expect(accessKeyMatches("", "correct-horse")).toBe(false);
  });
  it("never matches when no key is configured", () => {
    expect(accessKeyMatches("", "")).toBe(false);
  });
});

describe("session tokens", () => {
  it("round-trips", () => {
    expect(verifySessionToken(createSessionToken(SECRET), SECRET)).toBe(true);
  });
  it("rejects a token signed with another secret", () => {
    expect(verifySessionToken(createSessionToken("b".repeat(64)), SECRET)).toBe(false);
  });
  it("rejects a tampered payload", () => {
    const [, sig] = createSessionToken(SECRET).split(".");
    const forged = Buffer.from(JSON.stringify({ v: 1, exp: 9_999_999_999 })).toString("base64url");
    expect(verifySessionToken(`${forged}.${sig}`, SECRET)).toBe(false);
  });
  it("expires", () => {
    const now = Date.now();
    const token = createSessionToken(SECRET, now);
    expect(verifySessionToken(token, SECRET, now + (SESSION_TTL_SECONDS - 10) * 1000)).toBe(true);
    expect(verifySessionToken(token, SECRET, now + (SESSION_TTL_SECONDS + 10) * 1000)).toBe(false);
  });
  it("rejects garbage", () => {
    for (const t of [undefined, null, "", "abc", "a.b.c", "x".repeat(600)]) {
      expect(verifySessionToken(t, SECRET)).toBe(false);
    }
  });
});

describe("request helpers", () => {
  it("accepts same-origin and rejects cross-origin", () => {
    const ok = new Request("https://pulse.example/api/send", {
      method: "POST",
      headers: { origin: "https://pulse.example", host: "pulse.example" },
    });
    const bad = new Request("https://pulse.example/api/send", {
      method: "POST",
      headers: { origin: "https://evil.example", host: "pulse.example" },
    });
    const missing = new Request("https://pulse.example/api/send", { method: "POST", headers: { host: "pulse.example" } });
    expect(sameOrigin(ok)).toBe(true);
    expect(sameOrigin(bad)).toBe(false);
    expect(sameOrigin(missing)).toBe(false);
  });
  it("reads cookies", () => {
    const r = new Request("https://x", { headers: { cookie: "a=1; pulse_session=tok%2E1; b=2" } });
    expect(readCookie(r, "pulse_session")).toBe("tok.1");
    expect(readCookie(r, "missing")).toBeUndefined();
  });
});
