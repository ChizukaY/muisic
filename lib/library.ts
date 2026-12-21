import { get, put } from "@vercel/blob";
import { unstable_cache } from "next/cache";

export type SongMeta = { title?: string; artist?: string; cover?: string };
export type Playlist = { id: string; name: string; songs: string[] };
export type Library = { songs: Record<string, SongMeta>; playlists: Playlist[] };

export const LIBRARY_PATH = "data/library.json";
export const LIBRARY_TAG = "library";

const empty = (): Library => ({ songs: {}, playlists: [] });

// Lecture directe depuis le stockage (sans cache CDN) pour toujours avoir la dernière version
export async function readLibraryFresh(): Promise<Library> {
  return (await readLibraryWithEtag()).lib;
}

export async function readLibraryWithEtag(): Promise<{ lib: Library; etag: string | null }> {
  let res;
  try {
    res = await get(LIBRARY_PATH, { access: "public", useCache: false });
  } catch (e) {
    if ((e as Error).name === "BlobNotFoundError") return { lib: empty(), etag: null };
    throw e;
  }
  if (!res || !res.stream) return { lib: empty(), etag: null };
  const text = await new Response(res.stream).text();
  try {
    const data = JSON.parse(text) as Partial<Library>;
    return { lib: { songs: data.songs ?? {}, playlists: data.playlists ?? [] }, etag: res.blob.etag };
  } catch {
    return { lib: empty(), etag: res.blob.etag };
  }
}

export const getLibrary = unstable_cache(readLibraryFresh, ["library"], { tags: [LIBRARY_TAG] });

// Écrit seulement si le fichier n'a pas changé depuis la lecture (etag),
// sinon relit et recommence : aucune modification n'est perdue.
export async function updateLibrary(fn: (lib: Library) => void): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const { lib, etag } = await readLibraryWithEtag();
    fn(lib);
    try {
      await put(LIBRARY_PATH, JSON.stringify(lib), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: etag !== null,
        ...(etag ? { ifMatch: etag } : {}),
        contentType: "application/json",
        cacheControlMaxAge: 60,
      });
      return;
    } catch (e) {
      const name = (e as Error).name;
      const conflict = name === "BlobPreconditionFailedError" || /exist|precondition/i.test((e as Error).message);
      if (!conflict || attempt >= 8) throw e;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}
