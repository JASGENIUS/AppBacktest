import type { z } from "zod";
import { firstIssue } from "./validation";
import { env } from "./env";
import { SESSION_COOKIE, readCookie, sameOrigin, verifySessionToken } from "./auth";
import { rateLimit } from "./ratelimit";

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store");
  return Response.json(data, { ...init, headers });
}

export function error(status: number, message: string, headers?: HeadersInit): Response {
  return json({ error: message }, { status, headers });
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
}

type GuardOptions = { limit?: number; windowMs?: number; bucket: string };

/**
 * Shared guard for private endpoints: rate limit, session check and (for
 * state-changing methods) a same-origin check. Returns a Response to send
 * back when the request must be rejected, otherwise null.
 */
export function guard(request: Request, options: GuardOptions): Response | null {
  const limit = rateLimit(
    `${options.bucket}:${clientIp(request)}`,
    options.limit ?? 60,
    options.windowMs ?? 60_000,
  );
  if (!limit.ok) {
    return error(429, "Too many requests. Slow down.", { "Retry-After": String(limit.retryAfterSeconds) });
  }
  const token = readCookie(request, SESSION_COOKIE);
  if (!verifySessionToken(token, env.sessionSecret())) return error(401, "Locked");
  if (request.method !== "GET" && request.method !== "HEAD" && !sameOrigin(request)) {
    return error(403, "Cross-origin request refused");
  }
  return null;
}

export async function readJson(request: Request, maxBytes = 16_384): Promise<unknown> {
  const text = await request.text();
  if (text.length > maxBytes) throw new Error("Request too large");
  return JSON.parse(text);
}

export function firstIssueResponse(err: z.ZodError): Response {
  return error(400, firstIssue(err));
}
