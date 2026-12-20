import { error, guard, json } from "@/lib/http";
import { deleteConfig } from "@/lib/store";
import { idSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = guard(request, { bucket: "configs", limit: 30 });
  if (denied) return denied;
  const parsed = idSchema.safeParse((await params).id);
  if (!parsed.success) return error(400, "Invalid id");
  await deleteConfig(parsed.data);
  return json({ ok: true });
}
