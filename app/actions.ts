"use server";

import { del } from "@vercel/blob";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { updateTag } from "next/cache";
import { AUTH_COOKIE, isLoggedIn, tokenForPassword } from "@/lib/auth";
import { SONGS_PREFIX, SONGS_TAG } from "@/lib/songs";
import { LIBRARY_TAG, updateLibrary, type Library, type SongMeta } from "@/lib/library";
import { addMix, getMix, MIX_TAG, type MixInfos } from "@/lib/mix/store";
import { deriveRemoteKey, type RemoteKey } from "@/lib/remote-key";

export async function login(_prev: string | null, formData: FormData): Promise<string | null> {
  const password = String(formData.get("password") ?? "");
  const token = tokenForPassword(password);
  if (!token) return "Mot de passe incorrect";
  (await cookies()).set(AUTH_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
  redirect("/");
}

export async function logout() {
  (await cookies()).delete(AUTH_COOKIE);
  redirect("/login");
}

async function requireLogin() {
  if (!(await isLoggedIn())) throw new Error("Non connecté");
}

async function mutateLibrary(fn: (lib: Library) => void) {
  await requireLogin();
  await updateLibrary(fn);
  updateTag(LIBRARY_TAG);
}

export async function refreshSongs() {
  await requireLogin();
  updateTag(SONGS_TAG);
}

export async function deleteSong(pathname: string) {
  await requireLogin();
  if (!pathname.startsWith(SONGS_PREFIX)) throw new Error("Fichier invalide");
  await del(pathname);
  await mutateLibrary((lib) => {
    const cover = lib.songs[pathname]?.cover;
    if (cover) del(cover).catch(() => {});
    delete lib.songs[pathname];
    for (const p of lib.playlists) p.songs = p.songs.filter((s) => s !== pathname);
    lib.liked = (lib.liked ?? []).filter((s) => s !== pathname);
    if (lib.stats) delete lib.stats[pathname];
    lib.history = (lib.history ?? []).filter((h) => h.p !== pathname);
  });
  updateTag(SONGS_TAG);
}

export async function setSongMeta(pathname: string, meta: SongMeta) {
  if (!pathname.startsWith(SONGS_PREFIX)) throw new Error("Fichier invalide");
  await mutateLibrary((lib) => {
    const old = lib.songs[pathname] ?? {};
    if (meta.cover !== undefined && old.cover && old.cover !== meta.cover) del(old.cover).catch(() => {});
    const next: SongMeta = { ...old };
    for (const [k, v] of Object.entries(meta) as [keyof SongMeta, string | undefined][]) {
      if (v === undefined) continue;
      const clean = v.trim().slice(0, 300);
      if (clean) next[k] = clean;
      else delete next[k];
    }
    lib.songs[pathname] = next;
  });
}

// Enregistre en une seule fois les infos de plusieurs sons uploadés (évite d'écraser des modifications)
export async function saveUploads(items: { pathname: string; meta: SongMeta }[], playlistId: string | null) {
  await mutateLibrary((lib) => {
    const p = playlistId ? lib.playlists.find((x) => x.id === playlistId) : undefined;
    for (const { pathname, meta } of items) {
      if (!pathname.startsWith(SONGS_PREFIX)) continue;
      const clean: SongMeta = {};
      for (const k of ["title", "artist", "cover"] as const) {
        const v = meta[k]?.trim().slice(0, 300);
        if (v) clean[k] = v;
      }
      if (Object.keys(clean).length) lib.songs[pathname] = { ...lib.songs[pathname], ...clean };
      if (p && !p.songs.includes(pathname)) p.songs.push(pathname);
    }
  });
}

export async function createPlaylist(name: string): Promise<string> {
  const id = crypto.randomUUID();
  const clean = name.trim().slice(0, 100) || "Nouvelle playlist";
  await mutateLibrary((lib) => {
    lib.playlists.push({ id, name: clean, songs: [] });
  });
  return id;
}

export async function renamePlaylist(id: string, name: string) {
  const clean = name.trim().slice(0, 100);
  if (!clean) return;
  await mutateLibrary((lib) => {
    const p = lib.playlists.find((x) => x.id === id);
    if (p) p.name = clean;
  });
}

export async function deletePlaylist(id: string) {
  await mutateLibrary((lib) => {
    lib.playlists = lib.playlists.filter((x) => x.id !== id);
  });
}

export async function addToPlaylist(id: string, pathname: string) {
  await mutateLibrary((lib) => {
    const p = lib.playlists.find((x) => x.id === id);
    if (p && !p.songs.includes(pathname)) p.songs.push(pathname);
  });
}

export async function removeFromPlaylist(id: string, pathname: string) {
  await mutateLibrary((lib) => {
    const p = lib.playlists.find((x) => x.id === id);
    if (p) p.songs = p.songs.filter((s) => s !== pathname);
  });
}

export async function moveInPlaylist(id: string, pathname: string, dir: -1 | 1) {
  await mutateLibrary((lib) => {
    const p = lib.playlists.find((x) => x.id === id);
    if (!p) return;
    const i = p.songs.indexOf(pathname);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= p.songs.length) return;
    [p.songs[i], p.songs[j]] = [p.songs[j], p.songs[i]];
  });
}

export async function setLiked(pathname: string, liked: boolean) {
  if (!pathname.startsWith(SONGS_PREFIX)) throw new Error("Fichier invalide");
  await mutateLibrary((lib) => {
    const list = (lib.liked ?? []).filter((s) => s !== pathname);
    // Le dernier aimé en premier
    lib.liked = liked ? [pathname, ...list] : list;
  });
}

// Salon et clé de la télécommande, réservés aux appareils connectés au site
export async function getRemoteKey(): Promise<RemoteKey> {
  await requireLogin();
  return deriveRemoteKey();
}

export type PendingStats = {
  plays: Record<string, number>;
  seconds: Record<string, number>;
  history: { p: string; t: number }[];
};

// Enregistre d'un coup les écoutes accumulées sur l'appareil (pour économiser les opérations de stockage)
export async function recordStats(pending: PendingStats) {
  await mutateLibrary((lib) => {
    const stats = (lib.stats ??= {});
    const touch = (p: string) => (stats[p] ??= { plays: 0, seconds: 0, last: 0 });
    for (const [p, n] of Object.entries(pending.plays ?? {})) {
      if (!p.startsWith(SONGS_PREFIX) || !(n > 0)) continue;
      touch(p).plays += Math.min(n, 1000);
    }
    for (const [p, sec] of Object.entries(pending.seconds ?? {})) {
      if (!p.startsWith(SONGS_PREFIX) || !(sec > 0)) continue;
      touch(p).seconds += Math.min(sec, 24 * 3600);
    }
    const hist = (pending.history ?? []).filter((h) => h.p?.startsWith(SONGS_PREFIX) && h.t > 0);
    for (const h of hist) touch(h.p).last = Math.max(touch(h.p).last, h.t);
    lib.history = [...hist.sort((a, b) => b.t - a.t), ...(lib.history ?? [])].slice(0, 100);
  });
}

export async function resetStats() {
  await mutateLibrary((lib) => {
    lib.stats = {};
    lib.history = [];
  });
}

// Analyses des sons pour le mix auto, partagées entre les appareils
export async function getMixInfos(): Promise<MixInfos> {
  await requireLogin();
  return getMix();
}

export async function saveMixInfos(items: MixInfos) {
  await requireLogin();
  await addMix(items);
  updateTag(MIX_TAG);
}
