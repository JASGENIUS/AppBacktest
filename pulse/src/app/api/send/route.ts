import { send } from "@vercel/queue";
import { error, firstIssueResponse, guard, json, readJson } from "@/lib/http";
import { deliverToAll, type PushMessage } from "@/lib/push";
import { listSubscriptions, newId, saveConfig } from "@/lib/store";
import { sendSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const QUEUE_TOPIC = "pulse-deliver";
const DAY = 24 * 60 * 60;
const MAX_RETENTION = 7 * DAY;

export async function POST(request: Request) {
  const denied = guard(request, { bucket: "send", limit: 30 });
  if (denied) return denied;

  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = sendSchema.safeParse(body);
  if (!parsed.success) return firstIssueResponse(parsed.error);
  const { title, body: text, iconId, delaySeconds } = parsed.data;

  const subscriptions = await listSubscriptions();
  if (subscriptions.length === 0) {
    return error(409, "No device has notifications turned on yet. Tap “Enable notifications” on your iPhone first.");
  }

  const message: PushMessage = {
    title,
    body: text,
    iconId,
    tag: newId(),
    createdAt: new Date().toISOString(),
  };

  // Remember this configuration for reuse. Never let it block delivery.
  const saving = saveConfig({ title, body: text, iconId, delaySeconds }).catch((err) =>
    console.error("saveConfig failed", err),
  );

  if (delaySeconds === 0) {
    const report = await deliverToAll(message);
    await saving;
    if (report.delivered === 0) {
      return error(
        502,
        report.removed > 0
          ? "Your device's subscription had expired. Re-enable notifications in Pulse and try again."
          : "The push service refused the notification. Try again in a moment.",
      );
    }
    return json({ status: "sent", deliverAt: message.createdAt, devices: report.delivered });
  }

  // Durable delay: the message is held by Vercel Queues and pushed to the
  // consumer function when due. Nothing here relies on this function living on.
  const { messageId } = await send(QUEUE_TOPIC, message, {
    delaySeconds,
    retentionSeconds: Math.min(delaySeconds + DAY, MAX_RETENTION),
    idempotencyKey: message.tag,
  });
  await saving;
  return json({
    status: "scheduled",
    messageId,
    deliverAt: new Date(Date.now() + delaySeconds * 1000).toISOString(),
    devices: subscriptions.length,
  });
}
