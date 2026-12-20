// Prints fresh secrets for .env: VAPID key pair, access key, session secret.
import webpush from "web-push";
import { randomBytes } from "node:crypto";

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log(`PULSE_ACCESS_KEY=${randomBytes(18).toString("base64url")}`);
console.log(`SESSION_SECRET=${randomBytes(48).toString("hex")}`);
