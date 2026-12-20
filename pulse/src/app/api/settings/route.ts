import { guard, json } from "@/lib/http";
import { getSettings } from "@/lib/store";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const denied = guard(request, { bucket: "read" });
  if (denied) return denied;
  const { appIconId } = await getSettings();
  return json({ appIconId });
}
