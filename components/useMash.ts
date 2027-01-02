"use client";

import { useEffect, useRef, useState } from "react";
import type { MixInfo } from "@/lib/mix/analyze.ts";
import { mashBlock, stemWindow, STEM_RATE, type Edge, type Mash, type Stereo } from "@/lib/mix/mash.ts";
import type { MixPlan } from "@/lib/mix/plan.ts";
import type { StemJob } from "@/lib/mix/stems.worker.ts";

type Item = { url: string; pathname: string };
type Side = "head" | "tail";

/** Essais commencés et jamais finis : si la page est tuée deux fois de suite (mémoire d'un téléphone), on arrête d'insister */
export const MASH_TRIES = "muisic-voix-essais";
const tries = () => Number(localStorage.getItem(MASH_TRIES)) || 0;

/**
 * Prépare le mix croisé entre `cur` et `next` : sépare la voix de la fin de l'un et du début de l'autre (une seule
 * fois par son, sur cet appareil), puis fabrique le passage. Tant que `plan` est null, le mix normal s'applique.
 */
export function useMash(enabled: boolean, cur: Item | null, next: Item | null, out: MixInfo | undefined, into: MixInfo | undefined, seconds: number, light: boolean) {
  const [plan, setPlan] = useState<{ key: string; plan: MixPlan } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const key = enabled && cur && next && out && into ? [cur.pathname, next.pathname, seconds, light].join("|") : null;
  const edges = useRef(new Map<string, Edge>());
  const args = useRef({ cur, next, out, into });
  args.current = { cur, next, out, into };

  useEffect(() => {
    const { cur, next, out, into } = args.current;
    setStatus(null);
    if (!key || !cur || !next || !out || !into || cur.url === next.url) return;
    const block = mashBlock(out, into);
    if (block) return setStatus(`Voix pas croisées : ${block}.`);
    if (light && tries() >= 2) return setStatus("Voix pas croisées : ce téléphone manque de mémoire. Touche « Croiser les voix » deux fois pour réessayer.");
    let stop = false;
    (async () => {
      const side = async (item: Item, info: MixInfo, which: Side) => {
        const id = `${item.pathname}|${which}|${light}`;
        let edge = edges.current.get(id);
        if (!edge) {
          edge = await loadEdge(item, info, which, light, (p) => !stop && setStatus(`Séparation des voix… ${Math.round(p * 100)} %`), () => stop);
          edges.current.set(id, edge);
          // Environ 30 Mo chacun : on ne garde que de quoi refaire le passage si un réglage change
          for (const k of [...edges.current.keys()].slice(0, -2)) edges.current.delete(k);
        }
        return edge;
      };
      setStatus(light ? "Séparation des voix… (la première fois, 40 Mo à télécharger)" : "Séparation des voix…");
      const a = await side(cur, out, "tail");
      if (stop) return;
      const b = await side(next, into, "head");
      if (stop) return;
      // Laisse finir un curseur qu'on déplace
      await new Promise((r) => setTimeout(r, 300));
      if (stop) return;
      const mash = (await ask({ do: "mash", out, into, a, b, seconds })) as Mash | null;
      if (stop) return;
      setStatus(mash ? null : "Voix pas croisées : pas assez de voix à la fin de ce son ou au début du suivant.");
      if (!mash) return;
      const { beat, grids } = mash.plan;
      setPlan({
        key,
        plan: {
          kind: "beat",
          out: mash.out,
          in: mash.in,
          len: mash.len,
          // Chaque instru garde son tempo : rien à rattraper pendant ou après le passage
          ratio: 1,
          bend: 1,
          beat,
          grids,
          loop: null,
          keysMatch: null,
          mash: { audio: mash.audio, rate: STEM_RATE, turn: mash.turn },
        },
      });
    })().catch((e) => {
      if (stop) return;
      console.warn("Mix croisé impossible", e);
      setStatus("Voix pas croisées : la séparation des voix a échoué sur cet appareil.");
    });
    return () => {
      stop = true;
      setPlan(null);
    };
  }, [key, seconds, light]);

  return { plan: plan && plan.key === key ? plan.plan : null, status };
}

async function loadEdge(item: Item, info: MixInfo, which: Side, light: boolean, progress: (p: number) => void, stopped: () => boolean): Promise<Edge> {
  const res = await fetch(item.url);
  if (!res.ok) throw new Error(`Son illisible (${res.status})`);
  const audio = await new OfflineAudioContext(2, 1, STEM_RATE).decodeAudioData(await res.arrayBuffer());
  const [i0, i1] = stemWindow(info, which).map((t) => Math.min(audio.length, Math.round(t * STEM_RATE)));
  const full = [0, audio.numberOfChannels > 1 ? 1 : 0].map((c) => audio.getChannelData(c).slice(i0, i1)) as Stereo;
  const id = `${light ? "léger" : 2}|${item.pathname}|${which}`;
  let voice = await readVoice(id, full[0].length).catch(() => null);
  if (!voice) {
    // Son changé entre-temps : inutile de lancer le calcul
    if (stopped()) throw new Error("annulé");
    if (light) localStorage.setItem(MASH_TRIES, String(tries() + 1));
    try {
      voice = (await ask({ do: "split", full, light }, progress)) as Stereo;
    } finally {
      if (light) localStorage.removeItem(MASH_TRIES);
    }
    await writeVoice(id, voice, light ? 15 : 50).catch(() => {});
  }
  return { from: i0 / STEM_RATE, full, voice };
}

// --- Worker : un seul calcul à la fois, et le worker est arrêté ensuite pour rendre la mémoire (plus de 1 Go)

type Ask = StemJob extends infer J ? (J extends StemJob ? Omit<J, "id"> : never) : never;
let queue: Promise<unknown> = Promise.resolve();

function ask(job: Ask, progress?: (p: number) => void): Promise<unknown> {
  const run = () =>
    new Promise<unknown>((resolve, reject) => {
      const w = new Worker(new URL("../lib/mix/stems.worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (e: MessageEvent<{ progress?: number; result?: unknown; error?: string }>) => {
        if (e.data.progress !== undefined) return progress?.(e.data.progress);
        w.terminate();
        if (e.data.error) reject(new Error(e.data.error));
        else resolve(e.data.result);
      };
      w.onerror = (e) => {
        w.terminate();
        reject(new Error(e.message || "Calcul impossible"));
      };
      w.postMessage({ ...job, id: 0 });
    });
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

// --- Voix déjà séparées, gardées dans le navigateur

// Environ 6 Mo chacune : 50 au plus sur PC, 15 sur téléphone
type Saved = { at: number; voice: [Int16Array, Int16Array] };

function store<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("mewzic-voices", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("voices").createIndex("at", "at");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("voices", mode);
      const req = fn(tx.objectStore("voices"));
      tx.oncomplete = () => (db.close(), resolve(req.result));
      tx.onerror = tx.onabort = () => (db.close(), reject(tx.error));
    };
  });
}

async function readVoice(id: string, length: number): Promise<Stereo | null> {
  const saved = (await store("readonly", (s) => s.get(id))) as Saved | undefined;
  if (!saved || saved.voice[0].length !== length) return null;
  return saved.voice.map((c) => Float32Array.from(c, (v) => v / 32767)) as Stereo;
}

async function writeVoice(id: string, voice: Stereo, max: number) {
  const pcm = voice.map((c) => Int16Array.from(c, (v) => Math.max(-1, Math.min(1, v)) * 32767)) as Saved["voice"];
  await store("readwrite", (s) => s.put({ at: Date.now(), voice: pcm }, id));
  const keys = await store("readonly", (s) => s.index("at").getAllKeys());
  for (const k of keys.slice(0, -max)) await store("readwrite", (s) => s.delete(k));
}
