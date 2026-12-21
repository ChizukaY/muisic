"use server";

import { redirect } from "next/navigation";
import {
  checkCredentials,
  cleanUsername,
  createSession,
  destroySession,
  requireAdmin,
  requireUser,
  type User,
} from "@/lib/auth";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/password";
import { pathnameFromUrl, removeFile } from "@/lib/media";
import { SONGS_PREFIX } from "@/lib/songs";
import type { SongMeta } from "@/lib/library";

// ---------- Connexion ----------

export async function login(_prev: string | null, formData: FormData): Promise<string | null> {
  const username = String(formData.get("username") ?? "");
  const password = String(formData.get("password") ?? "");
  const user = await checkCredentials(username, password);
  if (!user) return "Identifiant ou mot de passe incorrect";
  await createSession(user.id);
  redirect("/");
}

export async function logout() {
  await destroySession();
  redirect("/login");
}

// ---------- Sons (bibliothèque commune) ----------

function checkPath(pathname: string) {
  if (!pathname.startsWith(SONGS_PREFIX)) throw new Error("Fichier invalide");
}

/** Seul celui qui a uploadé le son (ou l'admin) peut le modifier ou le supprimer. */
async function requireSongOwner(pathname: string): Promise<User> {
  checkPath(pathname);
  const user = await requireUser();
  const sql = await db();
  const [song] = await sql<{ uploaded_by: number | null }[]>`select uploaded_by from songs where pathname = ${pathname}`;
  if (!song) throw new Error("Son introuvable");
  if (!user.isAdmin && song.uploaded_by !== user.id) throw new Error("Seul celui qui a ajouté ce son peut le modifier");
  return user;
}

const coverFile = (cover: string | null | undefined) => (cover ? pathnameFromUrl(cover) : null);

export async function refreshSongs() {
  await requireUser();
}

export async function deleteSong(pathname: string) {
  await requireSongOwner(pathname);
  const sql = await db();
  const [song] = await sql<{ cover: string | null }[]>`delete from songs where pathname = ${pathname} returning cover`;
  await removeFile(pathname);
  await removeFile(coverFile(song?.cover));
}

function clean(v: string): string {
  return v.trim().slice(0, 300);
}

export async function setSongMeta(pathname: string, meta: SongMeta) {
  await requireSongOwner(pathname);
  const sql = await db();
  const [old] = await sql<{ cover: string | null }[]>`select cover from songs where pathname = ${pathname}`;
  if (meta.title !== undefined && clean(meta.title)) {
    await sql`update songs set title = ${clean(meta.title)} where pathname = ${pathname}`;
  }
  if (meta.artist !== undefined) {
    await sql`update songs set artist = ${clean(meta.artist) || null} where pathname = ${pathname}`;
  }
  if (meta.cover !== undefined) {
    const cover = clean(meta.cover) || null;
    if (cover && !pathnameFromUrl(cover)?.startsWith("covers/")) throw new Error("Pochette invalide");
    await sql`update songs set cover = ${cover} where pathname = ${pathname}`;
    if (old?.cover && old.cover !== cover) await removeFile(coverFile(old.cover));
  }
}

// Enregistre en une seule fois les infos de plusieurs sons uploadés
export async function saveUploads(items: { pathname: string; meta: SongMeta }[], playlistId: string | null) {
  const user = await requireUser();
  const sql = await db();
  for (const { pathname, meta } of items) {
    if (!pathname.startsWith(SONGS_PREFIX)) continue;
    const title = meta.title ? clean(meta.title) : "";
    const artist = meta.artist ? clean(meta.artist) || null : null;
    const cover = meta.cover && pathnameFromUrl(meta.cover)?.startsWith("covers/") ? meta.cover : null;
    await sql`update songs set
                title = coalesce(nullif(${title}, ''), title),
                artist = coalesce(${artist}, artist),
                cover = coalesce(${cover}, cover)
              where pathname = ${pathname} and uploaded_by = ${user.id}`;
    if (playlistId) await addToPlaylist(playlistId, pathname);
  }
}

// ---------- Sons aimés (par compte) ----------

export async function setLiked(pathname: string, liked: boolean) {
  checkPath(pathname);
  const user = await requireUser();
  const sql = await db();
  if (liked) {
    await sql`insert into likes (user_id, pathname) values (${user.id}, ${pathname})
              on conflict (user_id, pathname) do update set liked_at = now()`;
  } else {
    await sql`delete from likes where user_id = ${user.id} and pathname = ${pathname}`;
  }
}

// ---------- Playlists (par compte) ----------

async function ownPlaylist(id: string): Promise<void> {
  const user = await requireUser();
  const sql = await db();
  const [p] = await sql`select 1 from playlists where id = ${id}::uuid and user_id = ${user.id}`.catch(() => []);
  if (!p) throw new Error("Playlist introuvable");
}

export async function createPlaylist(name: string): Promise<string> {
  const user = await requireUser();
  const id = crypto.randomUUID();
  const sql = await db();
  await sql`insert into playlists (id, user_id, name) values (${id}, ${user.id}, ${name.trim().slice(0, 100) || "Nouvelle playlist"})`;
  return id;
}

export async function renamePlaylist(id: string, name: string) {
  const cleanName = name.trim().slice(0, 100);
  if (!cleanName) return;
  await ownPlaylist(id);
  const sql = await db();
  await sql`update playlists set name = ${cleanName} where id = ${id}`;
}

export async function deletePlaylist(id: string) {
  await ownPlaylist(id);
  const sql = await db();
  await sql`delete from playlists where id = ${id}`;
}

export async function addToPlaylist(id: string, pathname: string) {
  checkPath(pathname);
  await ownPlaylist(id);
  const sql = await db();
  await sql`
    insert into playlist_songs (playlist_id, pathname, position)
    select ${id}, ${pathname}, coalesce(max(position) + 1, 0) from playlist_songs where playlist_id = ${id}
    on conflict do nothing`;
}

export async function removeFromPlaylist(id: string, pathname: string) {
  await ownPlaylist(id);
  const sql = await db();
  await sql`delete from playlist_songs where playlist_id = ${id} and pathname = ${pathname}`;
}

export async function moveInPlaylist(id: string, pathname: string, dir: -1 | 1) {
  await ownPlaylist(id);
  const sql = await db();
  await sql.begin(async (tx) => {
    const rows = await tx<{ pathname: string; position: number }[]>`
      select pathname, position from playlist_songs where playlist_id = ${id} order by position for update`;
    const i = rows.findIndex((r) => r.pathname === pathname);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= rows.length) return;
    await tx`update playlist_songs set position = ${rows[j].position} where playlist_id = ${id} and pathname = ${rows[i].pathname}`;
    await tx`update playlist_songs set position = ${rows[i].position} where playlist_id = ${id} and pathname = ${rows[j].pathname}`;
  });
}

// ---------- Comptes (admin) ----------

export async function createUser(_prev: string | null, formData: FormData): Promise<string | null> {
  await requireAdmin();
  const username = cleanUsername(String(formData.get("username") ?? ""));
  const password = String(formData.get("password") ?? "");
  if (!/^[a-z0-9._-]{2,40}$/.test(username)) return "Identifiant : 2 à 40 caractères (lettres, chiffres, . _ -)";
  if (password.length < 6) return "Mot de passe : 6 caractères minimum";
  const sql = await db();
  const res = await sql`insert into users (username, password_hash) values (${username}, ${await hashPassword(password)})
                        on conflict (username) do nothing returning id`;
  if (!res.length) return "Ce compte existe déjà";
  return "ok";
}

export async function resetPassword(userId: number, password: string) {
  await requireAdmin();
  if (password.length < 6) throw new Error("Mot de passe : 6 caractères minimum");
  const sql = await db();
  await sql`update users set password_hash = ${await hashPassword(password)} where id = ${userId}`;
  await sql`delete from sessions where user_id = ${userId}`;
}

export async function changeMyPassword(_prev: string | null, formData: FormData): Promise<string | null> {
  const user = await requireUser();
  const current = String(formData.get("current") ?? "");
  const next = String(formData.get("next") ?? "");
  if (!(await checkCredentials(user.username, current))) return "Mot de passe actuel incorrect";
  if (next.length < 6) return "Nouveau mot de passe : 6 caractères minimum";
  const sql = await db();
  await sql`update users set password_hash = ${await hashPassword(next)} where id = ${user.id}`;
  return "ok";
}

export async function deleteUser(userId: number) {
  const admin = await requireAdmin();
  if (userId === admin.id) throw new Error("Tu ne peux pas supprimer ton propre compte");
  const sql = await db();
  await sql`delete from users where id = ${userId}`;
}
