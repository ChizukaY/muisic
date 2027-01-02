// Séparation légère, pour téléphone : Spleeter (Deezer, licence MIT). Moins propre que SCNet, mais il lui faut peu de
// mémoire et quelques secondes de calcul. Ici, tout sauf le réseau de neurones, passé en paramètre (`run`).
import type { Stereo } from "./mash.ts";

const SIZE = 4096;
const HOP = 1024;
/** Ce que le réseau regarde d'un coup : 512 tranches (12 s) de 1024 fréquences (jusqu'à 11 kHz), pour deux canaux */
const FRAMES = 512;
const BINS = 1024;
export const LIGHT_SHAPE = [2, 1, FRAMES, BINS];

/** Transformée de Fourier sur place (taille : puissance de 2) */
function makeFft(n: number) {
  const cos = Float64Array.from({ length: n / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / n));
  const sin = Float64Array.from({ length: n / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / n));
  const bits = Math.log2(n);
  const flip = Uint32Array.from({ length: n }, (_, i) => {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    return r;
  });
  return (re: Float64Array, im: Float64Array) => {
    for (let i = 0; i < n; i++) {
      const j = flip[i];
      if (j > i) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let half = 1; half < n; half *= 2) {
      const step = n / (2 * half);
      for (let i = 0; i < n; i += 2 * half)
        for (let k = 0; k < half; k++) {
          const [c, s] = [cos[k * step], -sin[k * step]];
          const [a, b] = [i + k, i + k + half];
          const x = re[b] * c - im[b] * s;
          const y = re[b] * s + im[b] * c;
          re[b] = re[a] - x;
          im[b] = im[a] - y;
          re[a] += x;
          im[a] += y;
        }
    }
  };
}

/** `run` reçoit les niveaux du mélange (forme LIGHT_SHAPE) et rend ceux de la voix et de l'instru */
export async function separateLight(
  full: Stereo,
  run: (x: Float32Array) => Promise<[Float32Array, Float32Array]>,
  progress?: (p: number) => void,
): Promise<Stereo> {
  const fft = makeFft(SIZE);
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
  const n = full[0].length;
  const pad = SIZE - HOP; // pour que les bords soient couverts par autant de tranches que le reste
  const frames = Math.ceil((n + pad) / HOP);
  const out: Stereo = [new Float32Array(n), new Float32Array(n)];
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  const half = SIZE / 2;
  // Les deux canaux passent ensemble, l'un en partie réelle, l'autre en partie imaginaire
  const load = (f: number) => {
    const at = f * HOP - pad;
    for (let i = 0; i < SIZE; i++) {
      re[i] = (full[0][at + i] ?? 0) * win[i];
      im[i] = (full[1][at + i] ?? 0) * win[i];
    }
    fft(re, im);
  };
  // Fenêtre appliquée deux fois, tranches espacées d'un quart : la somme vaut 1,5
  const scale = 1 / (1.5 * SIZE);
  for (let f0 = 0; f0 < frames; f0 += FRAMES) {
    const count = Math.min(FRAMES, frames - f0);
    const x = new Float32Array(2 * FRAMES * BINS);
    for (let f = 0; f < count; f++) {
      load(f0 + f);
      for (let k = 0; k < BINS; k++) {
        const j = (SIZE - k) % SIZE;
        x[f * BINS + k] = Math.hypot(re[k] + re[j], im[k] - im[j]) / 2;
        x[(FRAMES + f) * BINS + k] = Math.hypot(im[k] + im[j], re[j] - re[k]) / 2;
      }
    }
    const [voice, rest] = await run(x);
    const masks = [new Float64Array(half + 1), new Float64Array(half + 1)];
    for (let f = 0; f < count; f++) {
      for (const c of [0, 1]) {
        const at = (c * FRAMES + f) * BINS;
        let top = 0;
        for (let k = 0; k < BINS; k++) {
          const v = voice[at + k] ** 2;
          masks[c][k] = (v + 5e-11) / (v + rest[at + k] ** 2 + 1e-10);
          if (k >= BINS - 256) top += masks[c][k] / 256;
        }
        // Le réseau ne voit pas au-dessus de 11 kHz : on y prolonge ce qu'il dit juste en dessous
        masks[c].fill(top, BINS);
      }
      load(f0 + f);
      for (let k = 0; k <= half; k++) {
        const j = (SIZE - k) % SIZE;
        const [m0, m1] = [masks[0][k], masks[1][k]];
        // Canal gauche L et droit R, retrouvés par symétrie puis remélangés après leur masque
        const [lr, li] = [((re[k] + re[j]) / 2) * m0, ((im[k] - im[j]) / 2) * m0];
        const [rr, ri] = [((im[k] + im[j]) / 2) * m1, ((re[j] - re[k]) / 2) * m1];
        re[k] = lr - ri;
        im[k] = li + rr;
        re[j] = lr + ri;
        im[j] = rr - li;
      }
      // Transformée inverse : la même, en échangeant les deux parties
      fft(im, re);
      const at = (f0 + f) * HOP - pad;
      for (let i = Math.max(0, -at); i < SIZE && at + i < n; i++) {
        out[0][at + i] += re[i] * win[i] * scale;
        out[1][at + i] += im[i] * win[i] * scale;
      }
    }
    progress?.(Math.min(1, (f0 + FRAMES) / frames));
  }
  return out;
}
