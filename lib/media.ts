import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// Les fichiers audio et les pochettes sont rangés dans ce dossier (hors de la base)
export const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || "./media");
export const MEDIA_URL = "/media/";
export const FOLDERS = ["songs", "covers"] as const;

/** Chemin disque d'un fichier « songs/xxx.mp3 » ; refuse tout ce qui sort du dossier. */
export function diskPath(pathname: string): string {
  const [folder, ...rest] = pathname.split("/");
  if (!FOLDERS.includes(folder as (typeof FOLDERS)[number]) || rest.length !== 1 || !rest[0]) {
    throw new Error("Chemin invalide");
  }
  const name = rest[0];
  if (name === "." || name === ".." || name.includes("\\") || name.includes("\0")) throw new Error("Chemin invalide");
  return path.join(MEDIA_DIR, folder, name);
}

export const urlFor = (pathname: string) => MEDIA_URL + pathname.split("/").map(encodeURIComponent).join("/");

export function pathnameFromUrl(url: string): string | null {
  if (!url.startsWith(MEDIA_URL)) return null;
  try {
    return url.slice(MEDIA_URL.length).split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}

function cleanName(name: string): { base: string; ext: string } {
  const n = name.normalize("NFC").replace(/[\\/#?%\0<>:"|*]/g, "_").trim() || "fichier";
  const dot = n.lastIndexOf(".");
  const ext = dot > 0 ? n.slice(dot).toLowerCase().slice(0, 8) : "";
  return { base: (dot > 0 ? n.slice(0, dot) : n).slice(0, 150), ext };
}

/** Enregistre un flux dans songs/ ou covers/ avec un suffixe aléatoire (comme Vercel Blob). */
export async function saveStream(
  folder: (typeof FOLDERS)[number],
  name: string,
  body: ReadableStream<Uint8Array> | Uint8Array,
  maxBytes: number,
): Promise<{ pathname: string; size: number }> {
  const { base, ext } = cleanName(name);
  const pathname = `${folder}/${base}-${randomBytes(12).toString("base64url")}${ext}`;
  const dest = diskPath(pathname);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > maxBytes ? new Error("Fichier trop lourd") : null, chunk);
    },
  });
  const src = body instanceof Uint8Array ? Readable.from([Buffer.from(body)]) : Readable.fromWeb(body as never);
  try {
    await pipeline(src, limit, createWriteStream(tmp));
    if (size === 0) throw new Error("Fichier vide");
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return { pathname, size };
}

export async function removeFile(pathname: string | null | undefined) {
  if (!pathname) return;
  try {
    await rm(diskPath(pathname), { force: true });
  } catch {}
}

export async function fileInfo(pathname: string) {
  const p = diskPath(pathname);
  const s = await stat(p);
  return { path: p, size: s.size, mtime: s.mtime };
}

export function openFile(p: string, start?: number, end?: number): ReadableStream {
  return Readable.toWeb(createReadStream(p, { start, end })) as ReadableStream;
}
