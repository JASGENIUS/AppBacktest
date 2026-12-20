import { error, guard, json } from "@/lib/http";
import { saveIcon } from "@/lib/store";
import { MAX_ICON_BYTES, sniffImageType } from "@/lib/validation";

export const dynamic = "force-dynamic";

/** Upload an icon (the client crops it to a 512×512 PNG first). */
export async function POST(request: Request) {
  const denied = guard(request, { bucket: "icons", limit: 15 });
  if (denied) return denied;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_ICON_BYTES) return error(413, "Image is too large (max 1 MB)");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0) return error(400, "Empty upload");
  if (bytes.byteLength > MAX_ICON_BYTES) return error(413, "Image is too large (max 1 MB)");
  const type = sniffImageType(bytes);
  if (!type) return error(415, "Only PNG or JPEG images are supported");
  const id = await saveIcon(bytes, type);
  return json({ id });
}
