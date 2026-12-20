import { error, firstIssueResponse, guard, json, readJson } from "@/lib/http";
import { deleteSubscription, hashId, listSubscriptions, saveSubscription } from "@/lib/store";
import { subscriptionSchema } from "@/lib/validation";
import { z } from "zod";

export const dynamic = "force-dynamic";

/** Lists registered devices (without their keys). */
export async function GET(request: Request) {
  const denied = guard(request, { bucket: "read" });
  if (denied) return denied;
  const subs = await listSubscriptions();
  return json({
    devices: subs.map((s) => ({ id: s.id, userAgent: s.userAgent, updatedAt: s.updatedAt })),
  });
}

/** Stores (or refreshes) this device's push subscription. */
export async function POST(request: Request) {
  const denied = guard(request, { bucket: "subscribe", limit: 20 });
  if (denied) return denied;
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = subscriptionSchema.safeParse(body);
  if (!parsed.success) return firstIssueResponse(parsed.error);
  const record = await saveSubscription({
    endpoint: parsed.data.endpoint,
    keys: parsed.data.keys,
    userAgent: request.headers.get("user-agent") ?? "",
  });
  return json({ id: record.id });
}

/** Removes a subscription, by endpoint (this device) or by id. */
export async function DELETE(request: Request) {
  const denied = guard(request, { bucket: "subscribe", limit: 20 });
  if (denied) return denied;
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = z
    .union([z.object({ endpoint: z.string().url().max(2048) }), z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) })])
    .safeParse(body);
  if (!parsed.success) return firstIssueResponse(parsed.error);
  const id = "id" in parsed.data ? parsed.data.id : hashId(parsed.data.endpoint);
  await deleteSubscription(id);
  return json({ ok: true });
}
