/**
 * Fixed-window rate limiter kept in function memory. Vercel's Fluid compute
 * reuses instances, so this throttles bursts effectively for a single-user
 * app; it is a best-effort layer on top of the access key, not a global quota.
 */
type Window = { count: number; resetAt: number };

const windows = new Map<string, Window>();

export type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now(),
): RateLimitResult {
  if (windows.size > 5000) {
    for (const [k, w] of windows) if (w.resetAt <= nowMs) windows.delete(k);
  }
  const current = windows.get(key);
  if (!current || current.resetAt <= nowMs) {
    windows.set(key, { count: 1, resetAt: nowMs + windowMs });
    return { ok: true };
  }
  if (current.count >= limit) {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000)) };
  }
  current.count += 1;
  return { ok: true };
}

export function resetRateLimits() {
  windows.clear();
}
