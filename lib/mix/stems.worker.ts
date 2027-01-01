import separate from "@audio/neural-separate";
import { backends } from "@audio/neural-runtime";
import { planMash, renderMash, STEM_RATE, type Edge, type Stereo } from "./mash.ts";
import type { MixInfo } from "./analyze.ts";

export type StemJob =
  | { id: number; do: "split"; full: Stereo }
  | { id: number; do: "mash"; out: MixInfo; into: MixInfo; a: Edge; b: Edge; seconds: number; speed: number };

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
  // Carte graphique si possible, sinon processeur
  const gpu = (await backends()).includes("webgpu");
  return gpu ? run("webgpu").catch(() => run("wasm")) : run("wasm");
}

self.onmessage = async (e: MessageEvent<StemJob>) => {
  const job = e.data;
  try {
    if (job.do === "split") {
      const voice = await split(job.full, (progress) => self.postMessage({ id: job.id, progress }));
      self.postMessage({ id: job.id, result: voice }, { transfer: voice.map((c) => c.buffer) });
    } else {
      const plan = planMash(job.out, job.into, job.a, job.b, job.seconds, job.speed);
      self.postMessage({ id: job.id, result: plan && renderMash(plan, job.a, job.b, job.speed) });
    }
  } catch (error) {
    self.postMessage({ id: job.id, error: String(error) });
  }
};
