import { env } from "@/lib/env";
import { guard, json } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const denied = guard(request, { bucket: "read" });
  if (denied) return denied;
  return json({ publicKey: env.vapidPublicKey() });
}
