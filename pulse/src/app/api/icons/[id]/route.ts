import { getIcon } from "@/lib/store";
import { idSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

/**
 * Serves an uploaded icon. Ids are 128-bit content hashes, so they are
 * unguessable; this stays public because notification renderers and the
 * Home Screen installer fetch icons without the session cookie.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsed = idSchema.safeParse((await params).id);
  if (!parsed.success) return new Response("Not found", { status: 404 });
  const icon = await getIcon(parsed.data);
  if (!icon) return new Response("Not found", { status: 404 });
  return new Response(Buffer.from(icon.bytes), {
    headers: {
      "Content-Type": icon.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
