"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getMixInfos, saveMixInfos } from "@/app/actions";
import { ANALYSIS_RATE, ANALYSIS_VERSION, type MixInfo } from "@/lib/mix/analyze.ts";

const CACHE_KEY = "muisic-mix-infos";
type Infos = Record<string, MixInfo>;
type Item = { url: string; pathname: string };

/**
 * Analyses des sons pour le mix auto. Chaque son n'est analysé qu'une fois, puis le résultat est partagé
 * entre les appareils. `first` : sons à analyser tout de suite ; `rest` : les autres, ensuite, un par un.
 */
export function useMixInfos(enabled: boolean, first: (Item | null)[], rest: Item[]) {
  const [infos, setInfos] = useState<Infos>({});
  const [working, setWorking] = useState<string | null>(null);
  const known = useRef<Infos>({});
  const unsaved = useRef<Infos>({});
  const failed = useRef(new Set<string>());
  const [ready, setReady] = useState(false);
  const busy = useRef(false);

  const keep = useCallback((more: Infos) => {
    for (const [p, i] of Object.entries(more)) if (i?.v === ANALYSIS_VERSION) known.current[p] = i;
    setInfos({ ...known.current });
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(known.current));
    } catch {}
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    try {
      keep(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}"));
    } catch {}
    getMixInfos()
      .then((i) => !stop && keep(i))
      .catch(() => {})
      .finally(() => !stop && setReady(true));
    return () => {
      stop = true;
    };
  }, [enabled, keep]);

  // Envoi groupé : chaque enregistrement compte dans le quota gratuit du stockage
  const save = useCallback(async () => {
    const batch = unsaved.current;
    if (!Object.keys(batch).length) return;
    unsaved.current = {};
    await saveMixInfos(batch).catch(() => {
      unsaved.current = { ...batch, ...unsaved.current };
    });
  }, []);

  const todo = [...first, ...rest].find((s): s is Item => !!s && !infos[s.pathname] && !failed.current.has(s.pathname)) ?? null;
  const todoPath = enabled && ready ? (todo?.pathname ?? null) : null;
  const todoRef = useRef(todo);
  todoRef.current = todo;
  const [round, setRound] = useState(0);

  useEffect(() => {
    const item = todoRef.current;
    if (busy.current) return;
    if (!todoPath || !item) {
      const t = setTimeout(save, 3000);
      return () => clearTimeout(t);
    }
    busy.current = true;
    setWorking(item.pathname);
    analyzeUrl(item.url)
      .then((info) => {
        unsaved.current[item.pathname] = info;
        keep({ [item.pathname]: info });
        if (Object.keys(unsaved.current).length >= 15) save();
      })
      .catch(() => failed.current.add(item.pathname))
      .finally(() => {
        busy.current = false;
        setWorking(null);
        setRound((n) => n + 1);
      });
  }, [todoPath, round, keep, save]);

  return { infos, working };
}

let worker: Worker | null = null;
let calls = 0;

async function analyzeUrl(url: string): Promise<MixInfo> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Son illisible (${res.status})`);
  // Le décodeur ramène directement le son à la fréquence de l'analyse
  const audio = await new OfflineAudioContext(1, 1, ANALYSIS_RATE).decodeAudioData(await res.arrayBuffer());
  const left = audio.getChannelData(0);
  const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
  const mid = new Float32Array(left.length);
  const side = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) {
    mid[i] = (left[i] + right[i]) / 2;
    side[i] = (left[i] - right[i]) / 2;
  }
  const w = (worker ??= new Worker(new URL("../lib/mix/worker.ts", import.meta.url), { type: "module" }));
  const id = ++calls;
  return new Promise((resolve, reject) => {
    const done = () => {
      w.removeEventListener("message", onMessage);
      w.removeEventListener("error", onError);
    };
    const onMessage = (e: MessageEvent<{ id: number; info?: MixInfo; error?: string }>) => {
      if (e.data.id !== id) return;
      done();
      if (e.data.info) resolve(e.data.info);
      else reject(new Error(e.data.error));
    };
    const onError = () => {
      done();
      worker = null;
      reject(new Error("Analyse impossible"));
    };
    w.addEventListener("message", onMessage);
    w.addEventListener("error", onError);
    w.postMessage({ id, mid, side }, [mid.buffer, side.buffer]);
  });
}
