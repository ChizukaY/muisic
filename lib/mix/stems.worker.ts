import separate from "@audio/neural-separate";
import { backends } from "@audio/neural-runtime";
import * as ort from "onnxruntime-web/wasm";
import { LIGHT_SHAPE, separateLight } from "./light.ts";
import { planMash, renderMash, STEM_RATE, type Edge, type Stereo } from "./mash.ts";
import type { MixInfo } from "./analyze.ts";

export type StemJob =
  | { id: number; do: "split"; full: Stereo; light: boolean }
  | { id: number; do: "mash"; out: MixInfo; into: MixInfo; a: Edge; b: Edge; seconds: number };

// Le modèle (SCNet, licence MIT, 13 Mo) est téléchargé une fois par le navigateur, puis gardé en cache
async function split(full: Stereo, progress?: (p: number) => void): Promise<Stereo> {
  const run = async (device: string) => {
    const { stems } = await separate(full, {
      sampleRate: STEM_RATE,
      model: "scnet",
      targets: ["vocals"],
      step: 0.5, // deux passages au lieu de quatre : deux fois plus rapide, presque aussi propre
      device,
      weights: process.env.NEXT_PUBLIC_STEM_WEIGHTS || undefined, // pour les tests, ou pour héberger le modèle soi-même
      progress: ({ chunk, totalChunks }) => progress?.(chunk / totalChunks),
    });
    return stems.vocals as Stereo;
  };
  // Plusieurs cœurs à la fois vont bien plus vite que la carte graphique sur ce modèle. Il faut pour ça que la page
  // soit « isolée » (voir next.config.ts) ; sinon, la carte graphique fait un peu mieux qu'un seul cœur
  if (self.crossOriginIsolated) {
    ort.env.wasm.numThreads = Math.max(1, Math.min(8, Math.ceil(navigator.hardwareConcurrency / 2)));
    return run("wasm");
  }
  const gpu = (await backends()).includes("webgpu");
  return gpu ? run("webgpu").catch(() => run("wasm")) : run("wasm");
}

// Modèle léger pour téléphone : deux fichiers de 20 Mo (voix, instru), téléchargés une fois puis gardés
const LIGHT = "https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/93ba771920ade509f8cbd6825b1a90856c797e08/";
const LIGHT_FILES = [
  ["vocals.fp16.onnx", "24cef84aedcd1fe87c0b743ef3370ad34dc1fabf6c9014d6128a75a538c7b668"],
  ["accompaniment.fp16.onnx", "d14cea55793cc531a5875f5f4da08207d1c5ab9292e8e0099a104eecb014fcc0"],
];

async function lightFile([name, sha]: string[]): Promise<Uint8Array> {
  const url = LIGHT + name;
  const cache = await caches.open("mewzic-voices").catch(() => null);
  const saved = await cache?.match(url);
  const res = saved ?? (await fetch(url));
  if (!res.ok) throw new Error(`Modèle introuvable (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hash !== sha) {
    await cache?.delete(url);
    throw new Error("Modèle abîmé");
  }
  if (!saved) await cache?.put(url, new Response(bytes)).catch(() => {});
  return bytes;
}

async function splitLight(full: Stereo, progress: (p: number) => void): Promise<Stereo> {
  ort.env.wasm.numThreads = 1;
  const nets: ort.InferenceSession[] = [];
  for (const file of LIGHT_FILES)
    nets.push(await ort.InferenceSession.create(await lightFile(file), { executionProviders: ["wasm"], enableCpuMemArena: false, enableMemPattern: false }));
  return separateLight(
    full,
    async (x) => {
      const out: Float32Array[] = [];
      for (const net of nets) {
        const y = await net.run({ [net.inputNames[0]]: new ort.Tensor("float32", x, LIGHT_SHAPE) });
        out.push(y[net.outputNames[0]].data as Float32Array);
      }
      return [out[0], out[1]];
    },
    progress,
  );
}

self.onmessage = async (e: MessageEvent<StemJob>) => {
  const job = e.data;
  try {
    if (job.do === "split") {
      const voice = await (job.light ? splitLight : split)(job.full, (progress) => self.postMessage({ id: job.id, progress }));
      self.postMessage({ id: job.id, result: voice }, { transfer: voice.map((c) => c.buffer) });
    } else {
      const plan = planMash(job.out, job.into, job.a, job.b, job.seconds);
      self.postMessage({ id: job.id, result: plan && renderMash(plan, job.a, job.b) });
    }
  } catch (error) {
    self.postMessage({ id: job.id, error: String(error) });
  }
};
