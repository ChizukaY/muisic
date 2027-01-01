// Petits morceaux de synthèse dont on connaît le tempo, la tonalité et la structure
import { ANALYSIS_RATE as SR } from "../lib/mix/analyze.ts";

export type Part = { bars: number; drums?: boolean; bass?: boolean; chords?: boolean; voice?: boolean };

/** `root` : note de basse en demi-tons MIDI ; `offset` : silence avant la première mesure */
export function synth(o: { bpm: number; root: number; minor?: boolean; offset?: number; parts: Part[]; swing?: number; kicks?: number[]; rate?: number }) {
  const sr = o.rate ?? SR;
  const beat = 60 / o.bpm;
  const offset = o.offset ?? 0;
  const bars = o.parts.reduce((s, p) => s + p.bars, 0);
  const n = Math.ceil((offset + bars * 4 * beat + 0.5) * sr);
  const mid = new Float32Array(n);
  const side = new Float32Array(n);
  let seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const add = (t: number, len: number, f: (x: number) => number, out = mid) => {
    const i0 = Math.round(t * sr);
    for (let i = 0; i < len * sr && i0 + i < n; i++) if (i0 + i >= 0) out[i0 + i] += f(i / sr);
  };
  const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);
  const kick = (t: number) => add(t, 0.25, (x) => 0.7 * Math.exp(-x * 14) * Math.sin(2 * Math.PI * (50 * x + 9 * (1 - Math.exp(-x * 30)))));
  const snare = (t: number) => add(t, 0.15, (x) => 0.35 * Math.exp(-x * 25) * noise());
  const hat = (t: number) => add(t, 0.04, (x) => 0.12 * Math.exp(-x * 90) * noise(), side);
  // I-vi-IV-V ou i-VI-III-VII
  const prog = o.minor ? [[0, 3, 7], [8, 12, 15], [3, 7, 10], [10, 14, 17]] : [[0, 4, 7], [9, 12, 16], [5, 9, 12], [7, 11, 14]];
  let bar = 0;
  for (const p of o.parts)
    for (let b = 0; b < p.bars; b++, bar++) {
      const t0 = offset + bar * 4 * beat;
      const chord = prog[bar % 4];
      if (p.drums) {
        for (const k of o.kicks ?? [0, 1, 2, 3]) kick(t0 + k * beat);
        snare(t0 + beat);
        snare(t0 + 3 * beat);
        for (let h = 0; h < 8; h++) hat(t0 + (h / 2 + (h % 2 ? (o.swing ?? 0) : 0)) * beat);
      }
      if (p.bass)
        for (let h = 0; h < 8; h++) add(t0 + (h * beat) / 2, beat * 0.45, (x) => 0.25 * Math.exp(-x * 3) * Math.sin(2 * Math.PI * hz(o.root - 12 + chord[0]) * x));
      if (p.chords)
        for (const c of chord)
          for (const [out, g] of [[mid, 0.05], [side, 0.04]] as const)
            add(t0, 4 * beat, (x) => g * Math.min(1, x * 30) * (Math.sin(2 * Math.PI * hz(o.root + 12 + c) * x) + 0.4 * Math.sin(4 * Math.PI * hz(o.root + 12 + c) * x)), out);
      if (p.voice)
        for (let s = 0; s < 6; s++) {
          const f = hz(o.root + 24 + chord[s % 3]);
          add(t0 + s * 0.66 * beat, 0.5 * beat, (x) => {
            const ph = 2 * Math.PI * (f * x + 0.3 * Math.sin(2 * Math.PI * 5.5 * x));
            let v = 0;
            for (let h = 1; h < 7; h++) v += Math.sin(h * ph) / h;
            return 0.16 * Math.min(1, x * 20) * v;
          });
        }
    }
  return { mid, side, beat, offset, sr };
}
