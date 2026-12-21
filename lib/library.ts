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
  let res;
  try {
    res = await get(LIBRARY_PATH, { access: "public", useCache: false });
  } catch (e) {
    if ((e as Error).name === "BlobNotFoundError") return empty();
    throw e;
  }
  if (!res || !res.stream) return empty();
  const text = await new Response(res.stream).text();
  try {
    const data = JSON.parse(text) as Partial<Library>;
    return { songs: data.songs ?? {}, playlists: data.playlists ?? [] };
  } catch {
    return empty();
  }
}

export const getLibrary = unstable_cache(readLibraryFresh, ["library"], { tags: [LIBRARY_TAG] });

export async function writeLibrary(lib: Library): Promise<void> {
  await put(LIBRARY_PATH, JSON.stringify(lib), {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 60,
  });
}
