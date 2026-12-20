import { cookies } from "next/headers";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  accessKeyMatches,
  createSessionToken,
  sameOrigin,
  verifySessionToken,
} from "@/lib/auth";
import { env } from "@/lib/env";
import { clientIp, error, json, readJson } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { loginSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

/** Whether this browser holds a valid session. */
export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return json({ authenticated: verifySessionToken(token, env.sessionSecret()) });
}

/** Exchange the private access key for a signed session cookie. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return error(403, "Cross-origin request refused");
  // 5 attempts per 15 minutes per IP: brute-forcing a 24-character key is hopeless.
  const limit = rateLimit(`login:${clientIp(request)}`, 5, 15 * 60_000);
  if (!limit.ok) {
    return error(429, `Too many attempts. Try again in ${Math.ceil(limit.retryAfterSeconds / 60)} min.`, {
      "Retry-After": String(limit.retryAfterSeconds),
    });
  }
  let body: unknown;
  try {
    body = await readJson(request, 1024);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success || !accessKeyMatches(parsed.data.key.trim(), env.accessKey())) {
    await new Promise((r) => setTimeout(r, 400));
    return error(401, "That key doesn't match.");
  }
  (await cookies()).set(SESSION_COOKIE, createSessionToken(env.sessionSecret()), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  return json({ authenticated: true });
}

export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return error(403, "Cross-origin request refused");
  (await cookies()).delete(SESSION_COOKIE);
  return json({ authenticated: false });
}
