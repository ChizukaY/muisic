// Copie la musique, les pochettes, les playlists et les favoris depuis Vercel Blob vers ce serveur.
// Lancement (voir README) : docker compose --profile import run --rm import
// Variables : BLOB_READ_WRITE_TOKEN, DATABASE_URL, MEDIA_DIR, ADMIN_USERNAME (compte qui reçoit playlists et favoris)
import { list } from "@vercel/blob";
import postgres from "postgres";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || "./media");
const ADMIN = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
if (!process.env.BLOB_READ_WRITE_TOKEN) {
  console.error("Il manque BLOB_READ_WRITE_TOKEN (Vercel → projet muisic → Storage → ton Blob store → .env.local).");
  process.exit(1);
}
const sql = postgres(process.env.DATABASE_URL, { max: 2, onnotice: () => {} });

async function listAll(prefix) {
  const out = [];
  let cursor;
  do {
    const res = await list({ prefix, cursor, limit: 1000 });
    out.push(...res.blobs);
    cursor = res.hasMore ? res.cursor : undefined;
  } while (cursor);
  return out;
}

async function download(blob) {
  const dest = path.join(MEDIA_DIR, ...blob.pathname.split("/"));
  if (!dest.startsWith(MEDIA_DIR + path.sep)) throw new Error(`Chemin refusé : ${blob.pathname}`);
  const done = await stat(dest).catch(() => null);
  if (done && done.size === blob.size) return; // déjà copié (on peut relancer le script)
  await mkdir(path.dirname(dest), { recursive: true });
  const res = await fetch(blob.url);
  if (!res.ok) throw new Error(`${blob.pathname} : ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

const title = (p) =>
  p.slice(p.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "").replace(/-[A-Za-z0-9]{16,}$/, "").replace(/_+/g, " ").trim();
const local = (url) => {
  if (!url) return null;
  try {
    return "/media/" + decodeURIComponent(new URL(url).pathname.slice(1)).split("/").map(encodeURIComponent).join("/");
  } catch {
    return null;
  }
};

// Attend que le site ait créé les tables et le compte admin
let admin;
for (let i = 0; i < 30 && !admin; i++) {
  admin = await sql`select id from users where username = ${ADMIN}`.then((r) => r[0]).catch(() => undefined);
  if (!admin) await new Promise((r) => setTimeout(r, 2000));
}
if (!admin) {
  console.error(`Compte « ${ADMIN} » introuvable. Ouvre d'abord le site une fois pour créer la base.`);
  process.exit(1);
}

const songs = await listAll("songs/");
const covers = await listAll("covers/");
console.log(`${songs.length} sons et ${covers.length} pochettes à copier…`);
let n = 0;
for (const b of [...songs, ...covers]) {
  await download(b);
  n++;
  if (n % 10 === 0) console.log(`  ${n}/${songs.length + covers.length}`);
}

// Bibliothèque (titres, artistes, pochettes, playlists, favoris) : le fichier le plus récent
// Les versions récentes sont data/library-<horodatage>-*.json ; data/library.json est l'ancien format
let libs = (await listAll("data/library-")).sort((a, b) => (a.pathname < b.pathname ? 1 : -1));
if (!libs.length) libs = await listAll("data/library.json");
const lib = libs[0] ? await (await fetch(libs[0].url, { cache: "no-store" })).json() : {};
const meta = lib.songs ?? {};

for (const b of songs) {
  const m = meta[b.pathname] ?? {};
  await sql`insert into songs (pathname, title, artist, cover, size, uploaded_by, uploaded_at)
            values (${b.pathname}, ${m.title || title(b.pathname) || b.pathname}, ${m.artist ?? null}, ${local(m.cover)},
                    ${b.size}, ${admin.id}, ${new Date(b.uploadedAt)})
            on conflict (pathname) do update set title = excluded.title, artist = excluded.artist, cover = excluded.cover`;
}
const known = new Set(songs.map((b) => b.pathname));

for (const p of lib.playlists ?? []) {
  const [row] = await sql`insert into playlists (id, user_id, name) values (${p.id}, ${admin.id}, ${p.name})
                          on conflict (id) do update set name = excluded.name returning id`;
  const items = (p.songs ?? []).filter((s) => known.has(s));
  for (const [i, s] of items.entries()) {
    await sql`insert into playlist_songs (playlist_id, pathname, position) values (${row.id}, ${s}, ${i})
              on conflict (playlist_id, pathname) do update set position = excluded.position`;
  }
}
const liked = lib.liked ??
  (lib.playlists ?? []).find((p) => /^(liked|aim[ée]s?|likes?)$/i.test(p.name.trim()))?.songs ?? [];
for (const [i, s] of liked.filter((s) => known.has(s)).entries()) {
  // Le premier de la liste est le plus récent
  await sql`insert into likes (user_id, pathname, liked_at) values (${admin.id}, ${s}, now() - ${`${i} seconds`}::interval)
            on conflict do nothing`;
}

console.log(`Terminé : ${songs.length} sons, ${(lib.playlists ?? []).length} playlists, ${liked.length} favoris pour « ${ADMIN} ».`);
await sql.end();
