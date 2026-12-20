# Pulse

A private web app for composing push notifications and sending them to your own iPhone. It runs on Next.js, TypeScript and Tailwind, and is hosted on Vercel.

## How it works

| Piece | Implementation |
| --- | --- |
| Push | Web Push with VAPID (`web-push`). The service worker in `public/sw.js` shows each notification. |
| Delays | Vercel Queues. `POST /api/send` publishes the message with `delaySeconds`. When the delay is up, Vercel calls the private consumer in `src/app/api/queues/deliver/route.ts`. No timers or long-running functions are involved. |
| Storage | A private Vercel Blob store holds push subscriptions, saved configurations (`configs/`), icons (`icons/`) and settings. |
| Auth | One access key (`PULSE_ACCESS_KEY`) is exchanged for an HMAC-signed, HttpOnly, SameSite=Strict cookie. Requests that change data must also come from the same origin. |
| Abuse limits | zod validation on every input. Image types are checked by their magic bytes. Per-IP rate limits: login allows 5 attempts per 15 min, send allows 30 per min. |
| PWA | `src/app/manifest.ts` with `display: standalone`, plus the Apple web-app meta tags in `layout.tsx`. |

### iOS limitations

- Web Push only works for a site added to the Home Screen (iOS 16.4 or later). The permission prompt must come from a tap.
- iOS ignores the per-notification `icon` and always shows the installed app's icon. To get a custom picture onto notifications, Pulse lets you **make an uploaded image the app icon** (served from `/api/app-icon`). After that, remove Pulse from the Home Screen and add it again, because iOS reads the icon only at install time.
- The app name on the Home Screen comes from the name you type in "Add to Home Screen".

## Environment

See `.env.example`. Run `npm run vapid` to generate the VAPID keys, an access key and a session secret. `BLOB_READ_WRITE_TOKEN` is set automatically when the Blob store is connected to the project.

## Scripts

```
npm run dev        # local dev (in-memory storage when no Blob token is set)
npm run lint
npm run typecheck
npm test
npm run build
```
