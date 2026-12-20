import "server-only";
import { getSettings } from "./store";

/**
 * Icon URLs carry the current icon id, so a new icon is a new URL. iOS caches
 * Home Screen icons by URL; an unchanged URL could hand back the old picture.
 */
export async function appIconUrl(size: 180 | 192 | 512): Promise<string> {
  let version = "default";
  try {
    version = (await getSettings()).appIconId ?? "default";
  } catch (err) {
    console.error("settings lookup failed", err);
  }
  return `/api/app-icon?size=${size}&v=${version}`;
}
