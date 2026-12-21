import { db } from "./db";
import { urlFor } from "./media";

export type Song = {
  url: string;
  pathname: string;
  title: string;
  artist: string | null;
  cover: string | null;
  size: number;
  uploadedAt: string;
  uploadedBy: number | null;
};

export const SONGS_PREFIX = "songs/";

export function titleFromPathname(pathname: string): string {
  const file = pathname.slice(pathname.lastIndexOf("/") + 1);
  const noExt = file.replace(/\.[^.]+$/, "");
  // Retire le suffixe aléatoire ajouté à l'upload
  return noExt.replace(/-[A-Za-z0-9_-]{16,}$/, "").replace(/[_]+/g, " ").trim() || file;
}

export async function getSongs(): Promise<Song[]> {
  const sql = await db();
  const rows = await sql<
    { pathname: string; title: string; artist: string | null; cover: string | null; size: string; uploaded_at: Date; uploaded_by: number | null }[]
  >`select pathname, title, artist, cover, size, uploaded_at, uploaded_by from songs`;
  return rows
    .map((r) => ({
      url: urlFor(r.pathname),
      pathname: r.pathname,
      title: r.title,
      artist: r.artist,
      cover: r.cover,
      size: Number(r.size),
      uploadedAt: r.uploaded_at.toISOString(),
      uploadedBy: r.uploaded_by,
    }))
    .sort((a, b) => a.title.localeCompare(b.title, "fr"));
}
