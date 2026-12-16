import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { StudioError } from "./errors.js";

/**
 * Frames from videos with ffmpeg: a contact sheet for the checks, first and last frame to
 * chain clips and check the cuts. ffmpeg is looked up in FFMPEG_PATH, in the Homebrew
 * folders and in the PATH.
 */

const run = promisify(execFile);

const CANDIDATES = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];

let cached: string | null | undefined;
/** Why the last ffmpeg found does not work (e.g. a missing library after a Homebrew update). */
let brokenReason: string | null = null;

async function works(bin: string): Promise<boolean> {
  try {
    await run(bin, ["-version"]);
    return true;
  } catch (e) {
    const msg = (e as Error).message;
    const lib = msg.match(/Library not loaded: (\S+)/)?.[1];
    brokenReason = `${bin} does not start${lib ? ` (missing ${lib})` : ""}`;
    return false;
  }
}

export async function findFfmpeg(): Promise<string | null> {
  if (cached !== undefined) return cached;
  const fromEnv = process.env.FFMPEG_PATH;
  const list = [...(fromEnv ? [fromEnv] : []), ...CANDIDATES].filter((p) => existsSync(p));
  for (const p of [...list, "ffmpeg"]) {
    if (await works(p)) return (cached = p);
  }
  return (cached = null);
}

export async function requireFfmpeg(): Promise<string> {
  const f = await findFfmpeg();
  if (!f) {
    throw new StudioError(
      "invalid_input",
      brokenReason
        ? `ffmpeg is installed but does not work: ${brokenReason}. On a Mac, fix it with: brew reinstall ffmpeg (then restart Claude Desktop).`
        : "ffmpeg not found. Install it (on a Mac: brew install ffmpeg) or set its path in FFMPEG_PATH in the .env file, then restart Claude Desktop.",
    );
  }
  return f;
}

function ffprobeFor(ffmpeg: string): string {
  if (ffmpeg === "ffmpeg") return "ffprobe";
  const probe = join(dirname(ffmpeg), "ffprobe");
  return existsSync(probe) ? probe : "ffprobe";
}

export async function videoDuration(ffmpeg: string, video: string): Promise<number | null> {
  try {
    const { stdout } = await run(ffprobeFor(ffmpeg), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]);
    const d = Number(stdout.trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

/** Contact sheet: one frame every 1/fps seconds, in a grid of `cols` columns. */
export async function contactSheet(
  ffmpeg: string,
  video: string,
  out: string,
  opts: { fps?: number; cols?: number; width?: number } = {},
): Promise<{ path: string; frames: number; fps: number }> {
  const fps = opts.fps ?? 2;
  const cols = opts.cols ?? 6;
  const width = opts.width ?? 240;
  const duration = (await videoDuration(ffmpeg, video)) ?? 6;
  const frames = Math.max(1, Math.ceil(duration * fps));
  const rows = Math.max(1, Math.ceil(frames / cols));
  await mkdir(dirname(out), { recursive: true });
  const label = "drawtext=text='%{pts\\:hms}':x=6:y=6:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.5";
  const base = `fps=${fps},scale=${width}:-2`;
  try {
    await run(ffmpeg, ["-v", "error", "-y", "-i", video, "-vf", `${base},${label},tile=${cols}x${rows}`, "-frames:v", "1", out]);
  } catch {
    // drawtext needs an ffmpeg built with freetype: without it, the sheet comes out without timestamps.
    await run(ffmpeg, ["-v", "error", "-y", "-i", video, "-vf", `${base},tile=${cols}x${rows}`, "-frames:v", "1", out]);
  }
  return { path: out, frames, fps };
}

/** Extracts a frame: "first", "last" or an instant in seconds. */
export async function extractFrame(ffmpeg: string, video: string, out: string, at: "first" | "last" | number): Promise<string> {
  await mkdir(dirname(out), { recursive: true });
  const args =
    at === "last"
      ? ["-v", "error", "-y", "-sseof", "-0.1", "-i", video, "-frames:v", "1", "-update", "1", out]
      : ["-v", "error", "-y", "-ss", String(at === "first" ? 0 : at), "-i", video, "-frames:v", "1", "-update", "1", out];
  await run(ffmpeg, args);
  if (!existsSync(out)) throw new StudioError("provider_error", `ffmpeg did not produce the frame (${at}) from ${video}.`);
  return out;
}

/** Two images side by side, at the same height (to see a cut). */
export async function sideBySide(ffmpeg: string, a: string, b: string, out: string, height = 640): Promise<string> {
  await mkdir(dirname(out), { recursive: true });
  await run(ffmpeg, [
    "-v", "error", "-y", "-i", a, "-i", b,
    "-filter_complex", `[0:v]scale=-2:${height}[l];[1:v]scale=-2:${height}[r];[l][r]hstack=inputs=2`,
    "-frames:v", "1", out,
  ]);
  return out;
}
