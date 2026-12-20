import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

describe("buildPayload", () => {
  it("stays small and points icons at our own routes", async () => {
    const { buildPayload } = await import("@/lib/push");
    const payload = buildPayload({
      title: "T".repeat(80),
      body: "B".repeat(400),
      iconId: "0123456789abcdef0123456789abcdef",
      tag: "ffffffffffffffffffffffffffffffff",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(new TextEncoder().encode(payload).length).toBeLessThan(4096);
    const data = JSON.parse(payload);
    expect(data.icon).toBe("/api/icons/0123456789abcdef0123456789abcdef");
    expect(data.ts).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
  });

  it("falls back to the app icon", async () => {
    const { buildPayload } = await import("@/lib/push");
    const data = JSON.parse(
      buildPayload({ title: "a", body: "b", iconId: null, tag: "t", createdAt: new Date().toISOString() }),
    );
    expect(data.icon).toBe("/api/app-icon?size=192");
  });
});
