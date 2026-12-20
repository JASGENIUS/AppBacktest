import { ImageResponse } from "next/og";
import { error, firstIssueResponse, guard, json, readJson } from "@/lib/http";
import { getIcon, getSettings, saveSettings } from "@/lib/store";
import { idSchema } from "@/lib/validation";
import { z } from "zod";

export const dynamic = "force-dynamic";

const SIZES = new Set([180, 192, 512]);

function defaultIcon(size: number) {
  const stroke = Math.round(size * 0.055);
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0b0b0c",
        }}
      >
        <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 100 100">
          <path
            d="M6 54 H30 L39 30 L52 76 L62 44 L68 54 H94"
            fill="none"
            stroke="#ffffff"
            strokeWidth={(stroke / (size * 0.62)) * 100}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    ),
    { width: size, height: size },
  );
}

/**
 * The Home Screen / notification icon. iOS shows the installed web app's
 * icon on every notification, so a custom icon chosen here is what appears
 * once Pulse is (re-)added to the Home Screen.
 */
export async function GET(request: Request) {
  const sizeParam = Number(new URL(request.url).searchParams.get("size") ?? "512");
  const size = SIZES.has(sizeParam) ? sizeParam : 512;
  try {
    const { appIconId } = await getSettings();
    if (appIconId) {
      const icon = await getIcon(appIconId);
      if (icon) {
        return new Response(Buffer.from(icon.bytes), {
          headers: { "Content-Type": icon.contentType, "Cache-Control": "public, max-age=60" },
        });
      }
    }
  } catch (err) {
    console.error("app icon lookup failed", err);
  }
  const response = defaultIcon(size);
  response.headers.set("Cache-Control", "public, max-age=60");
  return response;
}

/** Choose which uploaded icon becomes the app icon (null restores the default). */
export async function POST(request: Request) {
  const denied = guard(request, { bucket: "settings", limit: 20 });
  if (denied) return denied;
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return error(400, "Invalid request");
  }
  const parsed = z.object({ iconId: idSchema.nullable() }).safeParse(body);
  if (!parsed.success) return firstIssueResponse(parsed.error);
  if (parsed.data.iconId && !(await getIcon(parsed.data.iconId))) return error(404, "Icon not found");
  return json(await saveSettings({ appIconId: parsed.data.iconId }));
}
