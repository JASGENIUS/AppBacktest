import "server-only";

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value.trim();
}

export const env = {
  accessKey: () => required("PULSE_ACCESS_KEY"),
  sessionSecret: () => required("SESSION_SECRET"),
  vapidPublicKey: () => required("VAPID_PUBLIC_KEY"),
  vapidPrivateKey: () => required("VAPID_PRIVATE_KEY"),
  vapidSubject: () => required("VAPID_SUBJECT"),
  hasBlob: () => Boolean(process.env.BLOB_READ_WRITE_TOKEN),
  onVercel: () => Boolean(process.env.VERCEL),
};
