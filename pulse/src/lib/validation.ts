import { z } from "zod";

export const MAX_DELAY_SECONDS = 72 * 60 * 60; // 3 days, well inside the queue's 7-day retention.
export const ID_PATTERN = /^[a-f0-9]{32}$/;

const trimmed = (max: number, label: string) =>
  z
    .string()
    .transform((s) => s.replace(/\s+$/u, "").replace(/^\s+/u, ""))
    .pipe(z.string().min(1, `${label} is required`).max(max, `${label} must be ${max} characters or fewer`));

export const idSchema = z.string().regex(ID_PATTERN, "Invalid id");

export const notificationSchema = z.object({
  title: trimmed(80, "Title"),
  body: trimmed(400, "Message"),
  iconId: idSchema.nullish().transform((v) => v ?? null),
});

export const sendSchema = notificationSchema.extend({
  delaySeconds: z
    .number()
    .int("Delay must be whole seconds")
    .min(0)
    .max(MAX_DELAY_SECONDS, "Delay can be at most 72 hours"),
});

export const configSchema = notificationSchema.extend({
  delaySeconds: z.number().int().min(0).max(MAX_DELAY_SECONDS),
});

export const subscriptionSchema = z.object({
  endpoint: z
    .string()
    .url()
    .max(2048)
    .refine((u) => u.startsWith("https://"), "Endpoint must be https"),
  expirationTime: z.number().nullish(),
  keys: z.object({
    p256dh: z.string().min(16).max(256),
    auth: z.string().min(8).max(64),
  }),
});

export const loginSchema = z.object({ key: z.string().min(1).max(256) });

export type SendInput = z.infer<typeof sendSchema>;
export type ConfigInput = z.infer<typeof configSchema>;
export type SubscriptionInput = z.infer<typeof subscriptionSchema>;

/** Returns the first human-readable validation message. */
export function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Invalid request";
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

/** Sniffs the real image type from magic bytes rather than trusting the client. */
export function sniffImageType(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (PNG.every((b, i) => bytes[i] === b)) return "image/png";
  if (JPEG.every((b, i) => bytes[i] === b)) return "image/jpeg";
  return null;
}

export const MAX_ICON_BYTES = 1_000_000;
