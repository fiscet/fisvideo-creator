import { mkdir, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { StudioError } from "./errors.js";

export interface FetchedFile {
  data: Uint8Array;
  contentType?: string;
}

/** Scarica un file. Iniettabile nei test; gli URL `mock://` restituiscono un segnaposto. */
export type FileFetcher = (url: string) => Promise<FetchedFile>;

export const defaultFetchFile: FileFetcher = async (url) => {
  if (url.startsWith("mock://")) return { data: new TextEncoder().encode("mock media") };
  const res = await fetch(url);
  if (!res.ok) throw new StudioError("provider_error", `Download non riuscito (HTTP ${res.status}) da ${url}`);
  return {
    data: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get("content-type") ?? undefined,
  };
};

const BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
};

const BY_EXT: Record<string, string> = {
  ...Object.fromEntries(Object.entries(BY_TYPE).map(([type, ext]) => [ext, type])),
  ".jpeg": "image/jpeg",
};

export function extFor(url: string, contentType?: string): string {
  const type = contentType?.split(";")[0]?.trim().toLowerCase();
  if (type && BY_TYPE[type]) return BY_TYPE[type]!;
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    /* url non assoluto: usa com'è */
  }
  const ext = extname(pathname).toLowerCase();
  return ext && ext.length <= 5 ? ext : ".bin";
}

export function mimeFor(path: string): string {
  return BY_EXT[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Scarica `url` in `destWithoutExt` + estensione dedotta. Restituisce il percorso finale. */
export async function downloadTo(fetchFile: FileFetcher, url: string, destWithoutExt: string): Promise<string> {
  const file = await fetchFile(url);
  const dest = destWithoutExt + extFor(url, file.contentType);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, file.data);
  return dest;
}
