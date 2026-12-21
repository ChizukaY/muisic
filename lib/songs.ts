import { list } from "@vercel/blob";
import { unstable_cache } from "next/cache";

export type Song = {
  url: string;
  pathname: string;
  title: string;
  size: number;
  uploadedAt: string;
};

export const SONGS_PREFIX = "songs/";
export const SONGS_TAG = "songs";

export function titleFromPathname(pathname: string): string {
  const file = pathname.slice(pathname.lastIndexOf("/") + 1);
  const noExt = file.replace(/\.[^.]+$/, "");
  // Retire le suffixe aléatoire ajouté par Vercel Blob
  return noExt.replace(/-[A-Za-z0-9]{16,}$/, "").replace(/[_]+/g, " ").trim() || file;
}

// La liste est mise en cache : chaque appel à list() compte dans le quota gratuit.
export const getSongs = unstable_cache(
  async (): Promise<Song[]> => {
    const songs: Song[] = [];
    let cursor: string | undefined;
    do {
      const res = await list({ prefix: SONGS_PREFIX, cursor, limit: 1000 });
      for (const b of res.blobs) {
        songs.push({
          url: b.url,
          pathname: b.pathname,
          title: titleFromPathname(b.pathname),
          size: b.size,
          uploadedAt: new Date(b.uploadedAt).toISOString(),
        });
      }
      cursor = res.hasMore ? res.cursor : undefined;
    } while (cursor);
    return songs.sort((a, b) => a.title.localeCompare(b.title, "fr"));
  },
  ["songs-list"],
  { tags: [SONGS_TAG] },
);
