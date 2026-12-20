import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { del, get, list, put } from "@vercel/blob";
import { env } from "./env";

/**
 * Persistence on a private Vercel Blob store. Every record is its own small
 * JSON object, so writes never race on a shared document. Without a Blob
 * token (local development) an in-memory map stands in.
 */

export type StoredSubscription = {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent: string;
  createdAt: string;
  updatedAt: string;
};

export type SavedConfig = {
  id: string;
  title: string;
  body: string;
  iconId: string | null;
  delaySeconds: number;
  createdAt: string;
  lastUsedAt: string;
  uses: number;
};

export type StoredIcon = { bytes: Uint8Array; contentType: string };

export type Settings = { appIconId: string | null; updatedAt: string };

// Shared through globalThis so every server bundle in the process sees the same data.
const memoryKey = Symbol.for("pulse.memoryStore");
const memory: Map<string, { data: Uint8Array; contentType: string }> = ((
  globalThis as Record<symbol, unknown>
)[memoryKey] ??= new Map()) as Map<string, { data: Uint8Array; contentType: string }>;

export function newId(): string {
  return randomBytes(16).toString("hex");
}

export function hashId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

async function putRaw(pathname: string, data: Uint8Array | string, contentType: string) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  if (!env.hasBlob()) {
    memory.set(pathname, { data: bytes, contentType });
    return;
  }
  await put(pathname, Buffer.from(bytes), {
    access: "private",
    contentType,
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 60,
  });
}

async function getRaw(pathname: string): Promise<{ data: Uint8Array; contentType: string } | null> {
  if (!env.hasBlob()) return memory.get(pathname) ?? null;
  const result = await get(pathname, { access: "private", useCache: false });
  if (!result || result.statusCode !== 200) return null;
  const data = new Uint8Array(await new Response(result.stream).arrayBuffer());
  return { data, contentType: result.blob.contentType };
}

async function listPaths(prefix: string): Promise<string[]> {
  if (!env.hasBlob()) return [...memory.keys()].filter((k) => k.startsWith(prefix));
  const paths: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const blob of page.blobs) paths.push(blob.pathname);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return paths;
}

async function remove(pathname: string) {
  if (!env.hasBlob()) {
    memory.delete(pathname);
    return;
  }
  await del(pathname);
}

async function getJson<T>(pathname: string): Promise<T | null> {
  const raw = await getRaw(pathname);
  if (!raw) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw.data)) as T;
  } catch {
    return null;
  }
}

const putJson = (pathname: string, value: unknown) =>
  putRaw(pathname, JSON.stringify(value), "application/json");

// Subscriptions --------------------------------------------------------------

export async function saveSubscription(input: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent: string;
}): Promise<StoredSubscription> {
  const id = hashId(input.endpoint);
  const existing = await getJson<StoredSubscription>(`subs/${id}.json`);
  const now = new Date().toISOString();
  const record: StoredSubscription = {
    id,
    endpoint: input.endpoint,
    keys: input.keys,
    userAgent: input.userAgent.slice(0, 300),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await putJson(`subs/${id}.json`, record);
  return record;
}

export async function listSubscriptions(): Promise<StoredSubscription[]> {
  const paths = await listPaths("subs/");
  const records = await Promise.all(paths.map((p) => getJson<StoredSubscription>(p)));
  return records.filter((r): r is StoredSubscription => r !== null);
}

export async function deleteSubscription(id: string) {
  await remove(`subs/${id}.json`);
}

// Saved configurations ------------------------------------------------------

export const MAX_CONFIGS = 40;

/** Upserts a configuration. Identical content collapses into one entry. */
export async function saveConfig(input: {
  title: string;
  body: string;
  iconId: string | null;
  delaySeconds: number;
}): Promise<SavedConfig> {
  const id = hashId(`${input.title}\u0000${input.body}\u0000${input.iconId ?? ""}`);
  const existing = await getJson<SavedConfig>(`configs/${id}.json`);
  const now = new Date().toISOString();
  const record: SavedConfig = {
    id,
    ...input,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: now,
    uses: (existing?.uses ?? 0) + 1,
  };
  await putJson(`configs/${id}.json`, record);
  return record;
}

export async function listConfigs(): Promise<SavedConfig[]> {
  const paths = await listPaths("configs/");
  const records = (await Promise.all(paths.map((p) => getJson<SavedConfig>(p)))).filter(
    (r): r is SavedConfig => r !== null,
  );
  records.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  // Keep storage bounded: drop the oldest beyond the cap.
  const overflow = records.slice(MAX_CONFIGS);
  await Promise.all(overflow.map((r) => remove(`configs/${r.id}.json`)));
  return records.slice(0, MAX_CONFIGS);
}

export async function deleteConfig(id: string) {
  await remove(`configs/${id}.json`);
}

// Icons ----------------------------------------------------------------------

export async function saveIcon(bytes: Uint8Array, contentType: string): Promise<string> {
  const id = hashId(createHash("sha256").update(bytes).digest("hex"));
  await putRaw(`icons/${id}`, bytes, contentType);
  return id;
}

export async function getIcon(id: string): Promise<StoredIcon | null> {
  const raw = await getRaw(`icons/${id}`);
  return raw ? { bytes: raw.data, contentType: raw.contentType } : null;
}

// Settings -------------------------------------------------------------------

export async function getSettings(): Promise<Settings> {
  return (await getJson<Settings>("settings.json")) ?? { appIconId: null, updatedAt: "" };
}

export async function saveSettings(settings: Omit<Settings, "updatedAt">): Promise<Settings> {
  const record = { ...settings, updatedAt: new Date().toISOString() };
  await putJson("settings.json", record);
  return record;
}
