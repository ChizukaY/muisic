import { del, list, put } from "@vercel/blob";
import { unstable_cache } from "next/cache";
import { ANALYSIS_VERSION, type Grid, type MixInfo } from "./analyze.ts";
import { SONGS_PREFIX } from "@/lib/songs";

export type MixInfos = Record<string, MixInfo>;
export const MIX_TAG = "mix";

// Rangé à part de la bibliothèque : enregistrer une analyse ne peut donc jamais écraser une playlist.
// Même principe que lib/library.ts : un fichier neuf à chaque fois, pour ne jamais lire une version en cache.
const PREFIX = "data/mix-";

async function readFresh() {
  const { blobs } = await list({ prefix: PREFIX, limit: 1000 });
  blobs.sort((a, b) => (a.pathname < b.pathname ? 1 : -1));
  if (!blobs[0]) return { infos: {} as MixInfos, all: blobs };
  const res = await fetch(blobs[0].url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Lecture des analyses impossible (${res.status})`);
  return { infos: (await res.json()) as MixInfos, all: blobs };
}

export const getMix = unstable_cache(async () => (await readFresh()).infos, ["mix"], { tags: [MIX_TAG] });

const num = (x: unknown, min: number, max: number) => typeof x === "number" && x >= min && x <= max;
const grid = (g: Grid | null) => g === null || (num(g?.bpm, 30, 400) && num(g.beat, -10, 1e5) && num(g.conf, 0, 1) && curve(g.shape));
const curve = (s: unknown) => typeof s === "string" && /^\d{0,120}$/.test(s);

function clean(i: MixInfo): MixInfo | null {
  const ok =
    i?.v === ANALYSIS_VERSION &&
    num(i.dur, 0, 1e5) &&
    num(i.start, 0, 1e5) &&
    num(i.end, 0, 1e5) &&
    num(i.key, -1, 23) &&
    num(i.tune, -50, 50) &&
    grid(i.head) &&
    grid(i.tail) &&
    [i.headE, i.headV, i.tailE, i.tailV].every(curve);
  if (!ok) return null;
  const { v, dur, start, end, head, tail, key, tune, headE, headV, tailE, tailV } = i;
  return { v, dur, start, end, head, tail, key, tune, headE, headV, tailE, tailV };
}

export async function addMix(items: MixInfos) {
  const { infos, all } = await readFresh();
  for (const [p, i] of Object.entries(items).slice(0, 2000)) {
    const info = clean(i);
    if (p.startsWith(SONGS_PREFIX) && info) infos[p] = info;
  }
  await put(`${PREFIX}${Date.now().toString().padStart(15, "0")}.json`, JSON.stringify(infos), {
    access: "public",
    addRandomSuffix: true,
    contentType: "application/json",
  });
  const old = all.slice(1).map((b) => b.url);
  if (old.length) await del(old).catch(() => {});
}
