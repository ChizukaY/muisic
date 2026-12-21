import { db } from "./db";

export type SongMeta = { title?: string; artist?: string; cover?: string };
export type Playlist = { id: string; name: string; songs: string[] };

/** Playlists et sons aimés d'un compte (les sons eux-mêmes sont communs à tous). */
export async function getUserLibrary(userId: number): Promise<{ playlists: Playlist[]; liked: string[] }> {
  const sql = await db();
  const [playlists, items, liked] = await Promise.all([
    sql<{ id: string; name: string }[]>`select id, name from playlists where user_id = ${userId} order by created_at, name`,
    sql<{ playlist_id: string; pathname: string }[]>`
      select ps.playlist_id, ps.pathname from playlist_songs ps
      join playlists p on p.id = ps.playlist_id where p.user_id = ${userId} order by ps.position`,
    sql<{ pathname: string }[]>`select pathname from likes where user_id = ${userId} order by liked_at desc`,
  ]);
  const byId = new Map(playlists.map((p) => [p.id, { id: p.id, name: p.name, songs: [] as string[] }]));
  for (const it of items) byId.get(it.playlist_id)?.songs.push(it.pathname);
  return { playlists: [...byId.values()], liked: liked.map((l) => l.pathname) };
}
