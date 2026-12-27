import { del, list, put } from "@vercel/blob";
import { unstable_cache } from "next/cache";

export type SongMeta = { title?: string; artist?: string; cover?: string };
export type Playlist = { id: string; name: string; songs: string[] };
export type SongStats = { plays: number; seconds: number; last: number };
export type HistoryEntry = { p: string; t: number };
export type Library = {
  songs: Record<string, SongMeta>;
  playlists: Playlist[];
  liked?: string[];
  stats?: Record<string, SongStats>;
  history?: HistoryEntry[];
  remoteSecret?: string; // secret de la télécommande (voir lib/remote-key.ts)
};

export const LIBRARY_TAG = "library";

const empty = (): Library => ({ songs: {}, playlists: [] });

// Chaque sauvegarde crée un nouveau fichier data/library-<horodatage>-<aléatoire>.json.
// Un fichier neuf n'est jamais en cache sur le CDN, donc on lit toujours la bonne version.
const PREFIX = "data/library-";

async function latestVersion() {
  const { blobs } = await list({ prefix: PREFIX, limit: 1000 });
  blobs.sort((a, b) => (a.pathname < b.pathname ? 1 : -1));
  return { latest: blobs[0] ?? null, all: blobs };
}

async function readVersion(latest: { url: string } | null): Promise<Library> {
  if (!latest) {
    // Ancien format : un seul fichier data/library.json
    const { blobs } = await list({ prefix: "data/library.json", limit: 1 });
    if (!blobs[0]) return empty();
    latest = blobs[0];
  }
  const res = await fetch(latest.url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Lecture de la bibliothèque impossible (${res.status})`);
  try {
    const data = (await res.json()) as Partial<Library>;
    const playlists = data.playlists ?? [];
    // Première fois : reprend la playlist « Liked » créée à la main
    const liked =
      data.liked ?? playlists.find((p) => /^(liked|aim[ée]s?|likes?)$/i.test(p.name.trim()))?.songs.slice() ?? [];
    return { songs: data.songs ?? {}, playlists, liked, stats: data.stats ?? {}, history: data.history ?? [], remoteSecret: data.remoteSecret };
  } catch {
    return empty();
  }
}

export async function readLibraryFresh(): Promise<Library> {
  return readVersion((await latestVersion()).latest);
}

export const getLibrary = unstable_cache(readLibraryFresh, ["library"], { tags: [LIBRARY_TAG] });

export async function updateLibrary(fn: (lib: Library) => void): Promise<void> {
  const { latest, all } = await latestVersion();
  const lib = await readVersion(latest);
  fn(lib);
  const stamp = Date.now().toString().padStart(15, "0");
  await put(`${PREFIX}${stamp}.json`, JSON.stringify(lib), {
    access: "public",
    addRandomSuffix: true,
    contentType: "application/json",
  });
  // Garde les 3 versions précédentes au cas où, supprime les plus anciennes
  const old = all.slice(3).map((b) => b.url);
  if (old.length) await del(old).catch(() => {});
}
