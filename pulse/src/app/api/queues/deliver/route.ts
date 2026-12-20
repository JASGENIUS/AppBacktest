import { handleCallback } from "@vercel/queue";
import { deliverToAll, type PushMessage } from "@/lib/push";

export const dynamic = "force-dynamic";

/**
 * Queue consumer for delayed notifications. Vercel invokes it privately when
 * a message's delay elapses (it cannot be called from the internet). A thrown
 * error makes the queue redeliver; we only throw when nothing was delivered
 * and the failure looks transient, so a retry can't duplicate a notification.
 */
export const POST = handleCallback<PushMessage>(async (message, metadata) => {
  const report = await deliverToAll(message);
  console.log("delayed delivery", {
    messageId: metadata.messageId,
    attempt: metadata.deliveryCount,
    ...report,
  });
  if (report.delivered === 0 && report.transientFailures > 0) {
    throw new Error("Push service unavailable; will retry");
  }
});
