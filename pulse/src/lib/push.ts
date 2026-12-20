import "server-only";
import webpush, { WebPushError } from "web-push";
import { env } from "./env";
import { deleteSubscription, listSubscriptions } from "./store";

export type PushMessage = {
  title: string;
  body: string;
  iconId: string | null;
  /** Unique per send so iOS never collapses two notifications together. */
  tag: string;
  createdAt: string;
};

export type DeliveryReport = {
  attempted: number;
  delivered: number;
  removed: number;
  failed: number;
  transientFailures: number;
};

let configured = false;
function configure() {
  if (configured) return;
  webpush.setVapidDetails(env.vapidSubject(), env.vapidPublicKey(), env.vapidPrivateKey());
  configured = true;
}

/** The JSON the service worker receives. Kept small: Apple caps payloads at 4 KB. */
export function buildPayload(message: PushMessage): string {
  return JSON.stringify({
    title: message.title,
    body: message.body,
    icon: message.iconId ? `/api/icons/${message.iconId}` : "/api/app-icon?size=192",
    tag: message.tag,
    url: "/",
    ts: Date.parse(message.createdAt) || Date.now(),
  });
}

export async function deliverToAll(message: PushMessage): Promise<DeliveryReport> {
  configure();
  const subscriptions = await listSubscriptions();
  const report: DeliveryReport = {
    attempted: subscriptions.length,
    delivered: 0,
    removed: 0,
    failed: 0,
    transientFailures: 0,
  };
  const payload = buildPayload(message);

  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
          TTL: 60 * 60 * 4,
          urgency: "high",
          timeout: 15_000,
        });
        report.delivered += 1;
      } catch (err) {
        const status = err instanceof WebPushError ? err.statusCode : 0;
        if (status === 404 || status === 410) {
          // The browser unsubscribed or the subscription expired: forget it.
          await deleteSubscription(sub.id);
          report.removed += 1;
        } else {
          report.failed += 1;
          if (status === 0 || status === 429 || status >= 500) report.transientFailures += 1;
          console.error("push failed", { sub: sub.id, status, message: (err as Error).message });
        }
      }
    }),
  );
  return report;
}
