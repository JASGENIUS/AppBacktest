import { json } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Public readiness probe. Reports which settings are present, never their values. */
export async function GET() {
  const has = (name: string) => Boolean(process.env[name]?.trim());
  const config = {
    accessKey: has("PULSE_ACCESS_KEY"),
    sessionSecret: has("SESSION_SECRET"),
    vapid: has("VAPID_PUBLIC_KEY") && has("VAPID_PRIVATE_KEY") && has("VAPID_SUBJECT"),
    blob: has("BLOB_READ_WRITE_TOKEN"),
  };
  const ok = Object.values(config).every(Boolean);
  return json({ ok, config }, { status: ok ? 200 : 503 });
}
