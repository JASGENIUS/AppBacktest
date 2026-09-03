/**
 * The `openai` provider.
 *
 * It is deliberately thin: OpenAI speaks the same protocol the
 * `openai_compatible` provider already implements, so this is defaults, not a
 * second client. Writing a parallel implementation would double the surface
 * that has to keep parsing a model's JSON out of prose, which is the part that
 * actually goes wrong.
 *
 * What is worth testing is therefore the wiring: that the defaults are right,
 * that they can be overridden, and that a real request comes out shaped the way
 * the API expects. The last one runs against a local stub rather than the live
 * API, so the suite needs no key and costs nothing.
 */
import { createServer } from "node:http";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProvider } from "../src/providers/index";
import { loadConfig } from "../src/core/config";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePersona } from "../src/core/worldgen";
import type { DecideContext, Perception } from "../src/core/types";

let server: Server;
let baseUrl: string;
let lastRequest: { auth?: string; body: Record<string, unknown> } | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      lastRequest = {
        auth: req.headers.authorization,
        body: JSON.parse(raw || "{}") as Record<string, unknown>,
      };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"kind":"click","ref":"e1"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});

afterAll(() => server?.close());

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function configWith(providerYaml: string) {
  const dir = mkdtempSync(join(tmpdir(), "abt-openai-"));
  dirs.push(dir);
  const p = join(dir, "appbacktest.yaml");
  writeFileSync(
    p,
    [
      'app: { name: T, url: "http://localhost:1" }',
      providerYaml,
      "personas:",
      "  p: { patience: low }",
      "scenarios:",
      "  s:",
      "    persona: p",
      '    goal: "do the thing"',
      "    checks: [{ type: text, contains: ok }]",
      "",
    ].join("\n"),
  );
  return loadConfig(p);
}

describe("openai provider config", () => {
  it("needs only a model — the endpoint and key variable have sane defaults", () => {
    const cfg = configWith("provider: { type: openai, model: gpt-5 }");
    expect(cfg.provider).toMatchObject({
      type: "openai",
      model: "gpt-5",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
    });
  });

  it("lets both defaults be overridden, for a gateway or a proxy", () => {
    const cfg = configWith(
      "provider: { type: openai, model: gpt-5, baseUrl: 'http://gw.local/v1', apiKeyEnv: GATEWAY_KEY }",
    );
    expect(cfg.provider).toMatchObject({ baseUrl: "http://gw.local/v1", apiKeyEnv: "GATEWAY_KEY" });
  });

  it("rejects a config with no model rather than guessing one", () => {
    // Guessing a model means guessing the bill.
    expect(() => configWith("provider: { type: openai }")).toThrow(/model/i);
  });
});

describe("openai provider request", () => {
  const perception: Perception = {
    url: "http://app.local/",
    title: "App",
    textDigest: "a page",
    elements: [{ ref: "e1", role: "button", name: "Confirm", nth: 0 }],
  };

  it("sends a chat completion the API would accept, with the key as a bearer token", async () => {
    process.env.OPENAI_TEST_KEY = "sk-test-not-a-real-key";
    const provider = createProvider({
      type: "openai",
      model: "gpt-5",
      baseUrl,
      apiKeyEnv: "OPENAI_TEST_KEY",
    });
    const ctx: DecideContext = {
      goal: "confirm the order",
      persona: resolvePersona({ patience: "low" }),
      perception,
      stepIndex: 0,
      maxSteps: 12,
      history: [],
    };
    const action = await provider.decide(ctx);
    expect(action).toEqual({ kind: "click", ref: "e1" });

    expect(lastRequest?.auth).toBe("Bearer sk-test-not-a-real-key");
    expect(lastRequest?.body.model).toBe("gpt-5");
    expect(Array.isArray(lastRequest?.body.messages)).toBe(true);
    delete process.env.OPENAI_TEST_KEY;
  });

  it("names the missing variable rather than failing with an opaque 401", async () => {
    const provider = createProvider({
      type: "openai",
      model: "gpt-5",
      baseUrl,
      apiKeyEnv: "DEFINITELY_NOT_SET_ANYWHERE",
    });
    const ctx: DecideContext = {
      goal: "confirm the order",
      persona: resolvePersona({ patience: "low" }),
      perception,
      stepIndex: 0,
      maxSteps: 12,
      history: [],
    };
    await expect(provider.decide(ctx)).rejects.toThrow(/DEFINITELY_NOT_SET_ANYWHERE/);
  });
});
