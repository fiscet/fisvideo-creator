import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { StudioError } from "./errors.js";

/**
 * Fotogrammi dai video con ffmpeg: foglio provini per i controlli, primo e ultimo frame per
 * concatenare le clip e controllare i tagli. ffmpeg si cerca in FFMPEG_PATH, nelle cartelle
 * di Homebrew e nel PATH.
 */

const run = promisify(execFile);

const CANDIDATES = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];

let cached: string | null | undefined;
/** Perché l'ultimo ffmpeg trovato non funziona (es. libreria mancante dopo un aggiornamento di Homebrew). */
let brokenReason: string | null = null;

async function works(bin: string): Promise<boolean> {
  try {
    await run(bin, ["-version"]);
    return true;
  } catch (e) {
    const msg = (e as Error).message;
    const lib = msg.match(/Library not loaded: (\S+)/)?.[1];
    brokenReason = `${bin} non parte${lib ? ` (manca ${lib})` : ""}`;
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
        ? `ffmpeg è installato ma non funziona: ${brokenReason}. Su Mac si sistema con: brew reinstall ffmpeg (poi riavvia Claude Desktop).`
        : "ffmpeg non trovato. Installalo (su Mac: brew install ffmpeg) oppure indica il percorso in FFMPEG_PATH nel file .env, poi riavvia Claude Desktop.",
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

/** Foglio provini: un fotogramma ogni 1/fps secondi, in una griglia da `cols` colonne. */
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
    // drawtext richiede ffmpeg con freetype: senza, il foglio esce senza i tempi.
    await run(ffmpeg, ["-v", "error", "-y", "-i", video, "-vf", `${base},tile=${cols}x${rows}`, "-frames:v", "1", out]);
  }
  return { path: out, frames, fps };
}

/** Estrae un fotogramma: "first", "last" o un istante in secondi. */
export async function extractFrame(ffmpeg: string, video: string, out: string, at: "first" | "last" | number): Promise<string> {
  await mkdir(dirname(out), { recursive: true });
  const args =
    at === "last"
      ? ["-v", "error", "-y", "-sseof", "-0.1", "-i", video, "-frames:v", "1", "-update", "1", out]
      : ["-v", "error", "-y", "-ss", String(at === "first" ? 0 : at), "-i", video, "-frames:v", "1", "-update", "1", out];
  await run(ffmpeg, args);
  if (!existsSync(out)) throw new StudioError("provider_error", `ffmpeg non ha prodotto il fotogramma (${at}) da ${video}.`);
  return out;
}

/** Due immagini affiancate, alla stessa altezza (per vedere un taglio). */
export async function sideBySide(ffmpeg: string, a: string, b: string, out: string, height = 640): Promise<string> {
  await mkdir(dirname(out), { recursive: true });
  await run(ffmpeg, [
    "-v", "error", "-y", "-i", a, "-i", b,
    "-filter_complex", `[0:v]scale=-2:${height}[l];[1:v]scale=-2:${height}[r];[l][r]hstack=inputs=2`,
    "-frames:v", "1", out,
  ]);
  return out;
}
