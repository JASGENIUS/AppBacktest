/**
 * Writing secrets into .env, and keeping .env out of git.
 *
 * Small, but the two rules it enforces are the ones that hurt when broken:
 * never clobber a key someone already has working, and never let the file
 * holding a real key become the file that gets committed.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type UpsertOutcome = "written" | "kept-existing" | "tracked-by-git";

/** Owner-only. Shared CI runners and shared dev boxes have other local accounts. */
const SECRET_FILE_MODE = 0o600;

/**
 * Is git already tracking this file?
 *
 * .gitignore only governs a future `git add`. A .env that was committed before
 * anyone thought about it stays tracked regardless, and writing a live key
 * into it means the next `git add -u` ships the key. Best effort: no git, no
 * repo, or any other failure answers "no" rather than blocking the write.
 */
export function isTrackedByGit(cwd: string, relPath: string): boolean {
  try {
    const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", relPath], {
      cwd,
      stdio: "ignore",
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Set `key` in .env, creating the file if needed.
 *
 * A declared-but-empty key (what .env.example produces) is filled in; a key
 * with a value is left exactly as it is and reported back, because replacing
 * someone's working credential to fix their broken one is not a trade the
 * caller gets to make silently.
 */
export function upsertEnvKey(
  cwd: string,
  key: string,
  value: string,
  isTracked: (cwd: string, relPath: string) => boolean = isTrackedByGit,
): UpsertOutcome {
  const path = join(cwd, ".env");
  const line = `${key}=${value}`;

  if (!existsSync(path)) {
    writeSecret(path, `${line}\n`);
    return "written";
  }

  if (isTracked(cwd, ".env")) return "tracked-by-git";

  const content = readFileSync(path, "utf8");
  const lines = content.split("\n");
  const index = lines.findIndex((l) => l.startsWith(`${key}=`));
  // The rewritten line has to end the way its neighbours do, or a CRLF file
  // comes back with one stray LF line in the middle of it.
  const eol = lines[index ?? 0]?.endsWith("\r") ? "\r" : "";

  if (index !== -1) {
    // trim() is load-bearing, not cosmetic: a .env written by a Windows editor
    // ends its lines with CRLF, so a bare `KEY=` holds "\r" — which is not an
    // empty string, and would look like a value worth protecting.
    const existing = lines[index]!.slice(key.length + 1);
    if (existing.trim() !== "") return "kept-existing";
    lines[index] = `${line}${eol}`;
    writeSecret(path, lines.join("\n"));
    return "written";
  }

  const separator = content === "" || content.endsWith("\n") ? "" : `${eol}\n`;
  writeSecret(path, `${content}${separator}${line}${eol}\n`);
  return "written";
}

/**
 * Write, then lock the file down.
 *
 * The `mode` option on writeFileSync only applies when the file is CREATED, so
 * an existing .env — the common case, since `cp .env.example .env` comes first
 * in most setups — keeps whatever permissions it had. An explicit chmod is the
 * only thing that covers the overwrite path. Best effort: a filesystem with no
 * concept of modes (or a file owned by someone else) is not a reason to fail
 * a write that otherwise succeeded.
 */
function writeSecret(path: string, content: string): void {
  writeFileSync(path, content, { mode: SECRET_FILE_MODE });
  try {
    chmodSync(path, SECRET_FILE_MODE);
  } catch {
    // Windows has no POSIX mode bits; nothing to tighten there.
  }
}

/** Add an exact-line rule to .gitignore unless it is already there. */
export function ensureGitignored(cwd: string, pattern: string): void {
  const path = join(cwd, ".gitignore");
  const content = existsSync(path) ? readFileSync(path, "utf8") : "";
  const present = content.split("\n").some((l) => l.trim() === pattern);
  if (present) return;

  const separator = content === "" || content.endsWith("\n") ? "" : "\n";
  writeFileSync(path, `${content}${separator}${pattern}\n`);
}
