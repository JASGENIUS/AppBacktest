/**
 * One cheap call that proves a provider config actually works.
 *
 * This exists because of when the alternative fails. Without it, a mistyped
 * key, a wrong model id or an unreachable gateway is discovered after a browser
 * has launched and a scenario is half-run — the most expensive possible moment
 * and the least legible error. Here it costs one token and two seconds.
 *
 * Two things it must never do: report a generic failure (the provider already
 * said what was wrong, in a sentence a human can act on), and repeat the key
 * back (these messages get printed, screenshotted and pasted into issues).
 */

import type { VerifyProbe, VerifyResult } from "../cli/wizard";

const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";
/** Setup is interactive. Nobody waits two minutes to learn a key is wrong. */
const TIMEOUT_MS = 20_000;
const MAX_MESSAGE_CHARS = 300;

export interface VerifyOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export async function verifyProvider(probe: VerifyProbe, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const request = probe.type === "anthropic" ? anthropicRequest(probe, env) : openAiRequest(probe);
  const started = Date.now();

  let res: Response;
  try {
    res = await doFetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, message: redact(`cannot reach ${hostOf(request.url)}: ${reason}`, probe) };
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, message: redact(`${res.status} — ${explain(body)}`, probe) };
  }

  return { ok: true, detail: `${probe.model} responded in ${Date.now() - started}ms` };
}

function anthropicRequest(probe: Extract<VerifyProbe, { type: "anthropic" }>, env: NodeJS.ProcessEnv) {
  // A proxied or gateway setup is a working setup. Verifying against the public
  // API in that case would fail a key that the actual run would have accepted.
  const base = trimSlash(env.ANTHROPIC_BASE_URL ?? ANTHROPIC_BASE_URL);
  return {
    url: `${base}/messages`,
    headers: {
      "content-type": "application/json",
      "x-api-key": probe.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: { model: probe.model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] },
  };
}

function openAiRequest(probe: Extract<VerifyProbe, { type: "openai_compatible" }>) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // Ollama and other local endpoints reject a bearer token they never issued.
  if (probe.apiKey) headers.authorization = `Bearer ${probe.apiKey}`;
  return {
    url: `${trimSlash(probe.baseUrl)}/chat/completions`,
    headers,
    body: { model: probe.model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] },
  };
}

/** Pull the provider's own sentence out of its error envelope. */
function explain(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string };
    const message = parsed.error?.message ?? parsed.message;
    if (typeof message === "string" && message.trim() !== "") return message.trim();
  } catch {
    // Not JSON — an HTML error page or a proxy banner. The raw text still says more than "failed".
  }
  const text = body.trim().replace(/\s+/g, " ");
  return text === "" ? "no response body" : truncate(text);
}

/**
 * Strip the key from anything on its way to a terminal. Endpoints do echo
 * credentials back in error bodies, so this is not theoretical.
 */
function redact(message: string, probe: VerifyProbe): string {
  const cleaned = probe.apiKey ? message.split(probe.apiKey).join("***") : message;
  return truncate(cleaned);
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
