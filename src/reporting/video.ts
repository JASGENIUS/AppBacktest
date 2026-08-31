/**
 * Run video.
 *
 * Playwright records .webm. That plays fine in Chrome and Firefox and in the
 * replay viewer, but not in QuickTime, not in Slack previews, and not in most
 * bug trackers — which is exactly where a recording of a bug needs to end up.
 * So if ffmpeg is on PATH we also produce an .mp4, and if it is not we keep
 * the .webm and say so rather than failing.
 */

import { execFileSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

let ffmpegChecked = false;
let ffmpegAvailable = false;

/** Is ffmpeg usable? Probed once per process — it is not going to appear mid-run. */
export function hasFfmpeg(): boolean {
  if (ffmpegChecked) return ffmpegAvailable;
  ffmpegChecked = true;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 10_000 });
    ffmpegAvailable = true;
  } catch {
    ffmpegAvailable = false;
  }
  return ffmpegAvailable;
}

export interface RunVideo {
  /** POSIX path relative to the run directory. */
  webm?: string;
  mp4?: string;
}

/**
 * Move the recording to a predictable name beside the rest of the evidence,
 * and transcode to mp4 when possible.
 *
 * Playwright names videos with a random hash, which is fine for it and useless
 * for anyone opening the folder later.
 */
export function finalizeVideo(rawPath: string | undefined, runDirAbs: string): RunVideo {
  if (!rawPath || !existsSync(rawPath)) return {};

  const webmAbs = join(runDirAbs, "run.webm");
  try {
    if (dirname(rawPath) !== runDirAbs || rawPath !== webmAbs) renameSync(rawPath, webmAbs);
  } catch {
    return {}; // could not place it; a missing video must never fail a run
  }

  const out: RunVideo = { webm: "run.webm" };

  if (hasFfmpeg()) {
    const mp4Abs = join(runDirAbs, "run.mp4");
    try {
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-i", webmAbs,
          // yuv420p + even dimensions: without both, the file plays in ffplay
          // and nowhere else, which defeats the entire point of making an mp4.
          "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-pix_fmt", "yuv420p",
          "-c:v", "libx264",
          "-preset", "veryfast",
          "-crf", "28",
          "-movflags", "+faststart",
          mp4Abs,
        ],
        { stdio: "ignore", timeout: 180_000 },
      );
      if (existsSync(mp4Abs)) out.mp4 = "run.mp4";
    } catch {
      // Transcode failed. The webm is still there and still watchable.
    }
  }

  return out;
}
