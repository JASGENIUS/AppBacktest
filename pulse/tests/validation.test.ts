import { describe, expect, it } from "vitest";
import { MAX_DELAY_SECONDS, sendSchema, sniffImageType, subscriptionSchema } from "@/lib/validation";

describe("sendSchema", () => {
  const base = { title: "Mom", body: "Call me back", delaySeconds: 10 };

  it("accepts a normal notification and trims whitespace", () => {
    const r = sendSchema.parse({ ...base, title: "  Mom  " });
    expect(r.title).toBe("Mom");
    expect(r.iconId).toBeNull();
  });
  it("accepts each preset delay and the maximum", () => {
    for (const d of [0, 10, 30, 60, MAX_DELAY_SECONDS]) {
      expect(sendSchema.safeParse({ ...base, delaySeconds: d }).success).toBe(true);
    }
  });
  it("rejects empty, oversized and malformed input", () => {
    expect(sendSchema.safeParse({ ...base, title: "   " }).success).toBe(false);
    expect(sendSchema.safeParse({ ...base, body: "x".repeat(401) }).success).toBe(false);
    expect(sendSchema.safeParse({ ...base, delaySeconds: -1 }).success).toBe(false);
    expect(sendSchema.safeParse({ ...base, delaySeconds: 1.5 }).success).toBe(false);
    expect(sendSchema.safeParse({ ...base, delaySeconds: MAX_DELAY_SECONDS + 1 }).success).toBe(false);
    expect(sendSchema.safeParse({ ...base, iconId: "../../etc/passwd" }).success).toBe(false);
  });
  it("accepts a valid icon id", () => {
    expect(sendSchema.safeParse({ ...base, iconId: "0123456789abcdef0123456789abcdef" }).success).toBe(true);
  });
});

describe("subscriptionSchema", () => {
  const sub = {
    endpoint: "https://web.push.apple.com/QGuQyavXutnMH2",
    expirationTime: null,
    keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
  };
  it("accepts a real-shaped subscription", () => {
    expect(subscriptionSchema.safeParse(sub).success).toBe(true);
  });
  it("rejects non-https endpoints", () => {
    expect(subscriptionSchema.safeParse({ ...sub, endpoint: "http://web.push.apple.com/x" }).success).toBe(false);
  });
});

describe("sniffImageType", () => {
  it("detects PNG and JPEG by magic bytes", () => {
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  });
  it("rejects anything else, including SVG", () => {
    expect(sniffImageType(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
  });
});
