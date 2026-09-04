/**
 * Provider key verification — one cheap call, before anything is written.
 *
 * What matters here is the failure path, not the success path. A verifier that
 * reports "verification failed" teaches nothing and gets ignored; the provider
 * already said exactly what was wrong (401, wrong model id, DNS), so the job is
 * to carry that sentence back intact — without carrying the key back with it.
 *
 * A false negative is the expensive bug: it blocks setup for a key that works.
 * Hence the base-url override test.
 */
import { describe, expect, it } from "vitest";
import { verifyProvider } from "../src/providers/verify";

type Call = { url: string; init: RequestInit };

function stubFetch(response: Partial<Response> & { bodyText?: string }, calls: Call[] = []) {
  const impl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => response.bodyText ?? "{}",
    } as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("verifyProvider — anthropic", () => {
  it("reports success with the model that answered", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    const result = await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant-secret" },
      { fetchImpl: f.impl, env: {} },
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.detail).toContain("claude-opus-5");
  });

  it("spends one token to find out", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant-secret" },
      { fetchImpl: f.impl, env: {} },
    );

    // Verification runs on someone else's money. It must stay a rounding error.
    expect(JSON.parse(String(f.calls[0]!.init.body))).toMatchObject({ max_tokens: 1 });
  });

  it("authenticates the way Anthropic expects", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant-secret" },
      { fetchImpl: f.impl, env: {} },
    );

    const headers = f.calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-secret");
    expect(headers["anthropic-version"]).toBeTruthy();
    expect(f.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
  });

  it("honours ANTHROPIC_BASE_URL so a proxied setup is not failed by mistake", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant-secret" },
      { fetchImpl: f.impl, env: { ANTHROPIC_BASE_URL: "https://gateway.internal/v1" } },
    );

    expect(f.calls[0]!.url).toBe("https://gateway.internal/v1/messages");
  });

  it("carries the provider's own explanation back instead of a generic failure", async () => {
    const f = stubFetch({
      ok: false,
      status: 401,
      bodyText: JSON.stringify({ error: { message: "invalid x-api-key" } }),
    });

    const result = await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-typo" },
      { fetchImpl: f.impl, env: {} },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("401");
      expect(result.message).toContain("invalid x-api-key");
    }
  });

  it("never puts the key in the failure message", async () => {
    const f = stubFetch({ ok: false, status: 401, bodyText: "unauthorized: key sk-typo-secret rejected" });

    const result = await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-typo-secret" },
      { fetchImpl: f.impl, env: {} },
    );

    // The message gets printed, screenshotted and pasted into issues.
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).not.toContain("sk-typo-secret");
  });

  it("names the host when the endpoint cannot be reached at all", async () => {
    const impl = (async () => {
      throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
    }) as unknown as typeof fetch;

    const result = await verifyProvider(
      { type: "anthropic", model: "claude-opus-5", apiKey: "sk-ant" },
      { fetchImpl: impl, env: {} },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("api.anthropic.com");
  });
});

describe("verifyProvider — openai_compatible", () => {
  it("asks the endpoint the same question the runner will ask", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "openai_compatible", baseUrl: "https://integrate.api.nvidia.com/v1", model: "nvidia/nemotron-3", apiKey: "nv-key" },
      { fetchImpl: f.impl, env: {} },
    );

    expect(f.calls[0]!.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer nv-key");
  });

  it("sends no authorization header for a keyless endpoint", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "openai_compatible", baseUrl: "http://localhost:11434/v1", model: "llama3.1" },
      { fetchImpl: f.impl, env: {} },
    );

    // Ollama rejects a bearer token it never issued.
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("tolerates a trailing slash on the base url", async () => {
    const f = stubFetch({ ok: true, status: 200 });

    await verifyProvider(
      { type: "openai_compatible", baseUrl: "http://localhost:11434/v1/", model: "llama3.1" },
      { fetchImpl: f.impl, env: {} },
    );

    expect(f.calls[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
  });

  it("reports a wrong model id as the endpoint described it", async () => {
    const f = stubFetch({
      ok: false,
      status: 404,
      bodyText: JSON.stringify({ error: { message: "model 'typo-3' does not exist" } }),
    });

    const result = await verifyProvider(
      { type: "openai_compatible", baseUrl: "https://api.example.com/v1", model: "typo-3", apiKey: "k" },
      { fetchImpl: f.impl, env: {} },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("model 'typo-3' does not exist");
  });
});
