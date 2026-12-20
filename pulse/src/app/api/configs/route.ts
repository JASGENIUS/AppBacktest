import { error, firstIssueResponse, guard, json, readJson } from "@/lib/http";
import { listConfigs, saveConfig } from "@/lib/store";
import { configSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const denied = guard(request, { bucket: "read" });
  if (denied) return denied;
  return json({ configs: await listConfigs() });
}

export async function POST(request: Request) {
  const denied = guard(request, { bucket: "configs", limit: 30 });
  if (denied) return denied;
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) return firstIssueResponse(parsed.error);
  return json({ config: await saveConfig(parsed.data) });
}
