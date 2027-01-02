// Mix croisé : la voix d'un son posée sur l'instru de l'autre, puis l'inverse, puis passage net au second son.
// Fonctions pures : elles tournent dans un worker et se testent avec node.
import type { Grid, MixInfo } from "./analyze.ts";
import { foldTempo, keyShift, MIX_AUTO } from "./plan.ts";

export const STEM_RATE = 44100;
/** Durée séparée au début et à la fin d'un son, en secondes : juste de quoi fabriquer le passage, car c'est long à calculer */
export const STEM_EDGE = { head: 36, tail: 30 };
/** Ce qu'on accepte de couper d'une intro ou d'une fin sans voix pour arriver aux voix */
const MAX_SKIP = 40;
/** Écart de tempo maximal : au-delà, la voix étirée s'abîme trop (environ 32 %) */
const MAX_STRETCH = 0.28;

export type Stereo = [Float32Array, Float32Array];
/** Bout d'un son à STEM_RATE, qui commence à `from` secondes, et sa voix seule */
export type Edge = { from: number; full: Stereo; voice: Stereo };

export type MashPlan = {
  /** Position dans le premier son où la voix s'arrête, sur un premier temps */
  out: number;
  /** Position dans le second son à ce même instant */
  in: number;
  /** Durée, en secondes du premier son, de « voix 2 sur instru 1 » puis de « voix 1 sur instru 2 » (0 : absent) */
  first: number;
  second: number;
  /** D'où vient la voix du premier son dans la deuxième partie */
  voiceFrom: number;
  /** Vitesse de la voix 2 sur l'instru 1 ; celle de la voix 1 sur l'instru 2 est l'inverse. Les instrus gardent leur tempo */
  ratio: number;
  beat: number;
  bar: number;
  grids: [Grid, Grid];
  /** Transposition, en demi-tons, pour mettre la voix 2 dans la tonalité du son 1 (et l'opposé pour la voix 1) */
  shift: number;
};

const FRAME = 0.05;

/** Début et fin, en secondes, du bout de son à séparer : là où l'analyse entend des voix */
export function stemWindow(info: MixInfo, side: "head" | "tail"): [number, number] {
  const size = STEM_EDGE[side];
  const on = (curve: string, i: number) => Number(curve[i]) >= 5 && Number(curve[i + 1] ?? curve[i - 1]) >= 5;
  if (side === "head") {
    let i = 0;
    while (i < info.headV.length && !on(info.headV, i)) i++;
    const skip = i < info.headV.length ? Math.min(MAX_SKIP, Math.max(0, i - 8)) : 0;
    const from = Math.max(0, Math.min(info.start + skip - 0.5, info.end - size));
    return [from, Math.min(info.end, from + size)];
  }
  const { tailV } = info;
  let i = tailV.length - 1;
  while (i >= 0 && !on(tailV, i)) i--;
  const skip = i >= 0 ? Math.min(MAX_SKIP, Math.max(0, tailV.length - 1 - i - 4)) : 0;
  const to = Math.max(Math.min(info.end, info.start + size), info.end - skip);
  return [Math.max(0, to - size), to];
}

/** Ce qui empêche de croiser ces deux sons, avant même d'écouter les voix ; null si rien */
export function mashBlock(out: MixInfo, into: MixInfo): string | null {
  const weak = (g: Grid | null) => !g || g.conf < 0.3;
  if (weak(out.tail)) return "le rythme n'est pas assez net à la fin de ce son";
  if (weak(into.head)) return "le rythme n'est pas assez net au début du suivant";
  if (!foldTempo(out.tail!, into.head!, MAX_STRETCH)) return `tempos trop éloignés (${Math.round(out.tail!.bpm)} et ${Math.round(into.head!.bpm)} BPM)`;
  return null;
}

/** Niveaux toutes les 50 ms ; `on` vaut 1 quand quelqu'un chante ou rappe */
function levels(e: Edge) {
  const size = Math.round(FRAME * STEM_RATE);
  const n = Math.floor(e.full[0].length / size);
  const voice = new Float32Array(n);
  const beat = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let v = 0;
    let b = 0;
    for (let i = f * size; i < (f + 1) * size; i++)
      for (const c of [0, 1]) {
        v += e.voice[c][i] ** 2;
        b += (e.full[c][i] - e.voice[c][i]) ** 2;
      }
    voice[f] = Math.sqrt(v / size / 2);
    beat[f] = Math.sqrt(b / size / 2);
  }
  const top = (x: Float32Array) => Float32Array.from(x).sort()[Math.floor(x.length * 0.9)] || 0;
  const loudVoice = top(voice);
  const loudBeat = top(beat);
  // Trop faible par rapport à l'instru : ce sont des restes de séparation, pas une voix
  const real = loudVoice > 0.12 * loudBeat && loudVoice > 1e-3;
  const on = voice.map((v) => (real && v > 0.2 * loudVoice ? 1 : 0));
  const mean = (x: Float32Array, a: number, b: number) => {
    const i0 = Math.max(0, Math.round((a - e.from) / FRAME));
    const i1 = Math.min(n, Math.round((b - e.from) / FRAME));
    let s = 0;
    for (let i = i0; i < i1; i++) s += x[i];
    return i1 > i0 ? s / (i1 - i0) : 0;
  };
  return {
    end: e.from + n * FRAME,
    sings: (a: number, b: number) => mean(on, a, b),
    full: (a: number, b: number) => (loudBeat ? Math.min(1, mean(beat, a, b) / loudBeat) : 0),
    /** Décalage (en secondes) du meilleur endroit où couper la voix autour de `t` : entre deux mots */
    gap: (t: number, before: number, after: number) => {
      let best = 0;
      let low = Infinity;
      for (let d = -before; d <= after; d += FRAME) {
        const v = mean(voice, t + d - 0.03, t + d + 0.03) + Math.abs(d) * 0.05 * loudVoice;
        if (v < low) [low, best] = [v, d];
      }
      return best;
    },
  };
}

/** `a` : fin du premier son ; `b` : début du second. Null si les voix ne s'y prêtent pas */
export function planMash(out: MixInfo, into: MixInfo, a: Edge, b: Edge, seconds: number): MashPlan | null {
  const A = out.tail;
  const B = into.head;
  if (!A || !B || mashBlock(out, into)) return null;
  const ratio = foldTempo(A, B, MAX_STRETCH)!;
  const beat = 60 / A.bpm;
  const bar = 4 * beat;
  const barB = 240 / B.bpm;
  const la = levels(a);
  const lb = levels(b);
  const endA = Math.min(out.end, la.end);
  const endB = Math.min(into.end, lb.end);

  // Chaque partie fait 2, 4 ou 8 mesures : au plus près de 8 s, ou de la moitié de la durée choisie
  const goal = (seconds === MIX_AUTO ? 8 : Math.max(4, seconds / 2));
  const sizes = [2, 4, 8].sort((x, y) => Math.abs(Math.log((x * bar) / goal)) - Math.abs(Math.log((y * bar) / goal))).slice(0, 2);

  const grid = (g: Grid, step: number, from: number, to: number) => {
    const list: number[] = [];
    for (let t = g.beat + Math.ceil((from - g.beat) / step) * step; t <= to; t += step) list.push(t);
    return list;
  };
  let best: { score: number; plan: MashPlan } | null = null;
  for (const [rank, bars] of sizes.entries()) {
    const size = bars * bar;
    for (const [first, second] of [[size, size], [0, size], [size, 0]])
      for (const t of grid(A, bar, a.from + bar, endA - Math.max(first, second)))
        for (const voiceFrom of second ? [...new Set([t, t + first])] : [t]) {
          if (voiceFrom + second > endA + 0.1) continue;
          const sung = second ? la.sings(voiceFrom, voiceFrom + second) : 0;
          const bed = first ? la.full(t, t + first) : 1;
          if ((second && sung < 0.35) || bed < 0.35) continue;
          const last = Math.max(t + first, second ? voiceFrom + second : 0);
          for (const c of grid(B, barB, Math.max(into.start - 0.06, b.from), endB - (first + second + 2 * bar) * ratio)) {
            if (c < 0) continue;
            const c1 = c + first * ratio;
            const c2 = c1 + second * ratio;
            const sungB = first ? lb.sings(c, c1) : 0;
            const bedB = second ? lb.full(c1, c2) : 1;
            if ((first && sungB < 0.35) || bedB < 0.35) continue;
            const score =
              2 * sung +
              2 * sungB +
              1.5 * lb.sings(c2, c2 + 2 * bar * ratio) + // « ça switch directement sur l'autre rappeur »
              0.5 * bed +
              0.5 * bedB +
              (voiceFrom === t ? 0.1 : 0) - // le premier rappeur reprend là où il s'est arrêté
              0.02 * Math.max(0, out.end - last) -
              0.02 * Math.max(0, c - into.start) -
              0.3 * rank;
            if (best && score <= best.score) continue;
            best = { score, plan: { out: t, in: c, first, second, voiceFrom, ratio, beat, bar, grids: [A, B], shift: keyShift(out, into) } };
          }
        }
  }
  return best?.plan ?? null;
}

/** Lecture entre deux échantillons (interpolation cubique) */
function resample(x: Float32Array, step: number): Float32Array {
  if (Math.abs(step - 1) < 1e-6) return x;
  const out = new Float32Array(Math.floor(x.length / step));
  for (let i = 0; i < out.length; i++) {
    const p = i * step;
    const k = Math.floor(p);
    const f = p - k;
    const [a, b, c, d] = [x[k - 1] ?? 0, x[k] ?? 0, x[k + 1] ?? 0, x[k + 2] ?? 0];
    out[i] = b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
  }
  return out;
}

/**
 * Change la durée (`rate` : vitesse de lecture) et la hauteur (`pitch` : rapport de fréquence) séparément.
 * Méthode WSOLA : des tranches qui se recouvrent, décalées à peine pour que les ondes se raccordent.
 */
export function stretch(input: Stereo, rate: number, pitch = 1): Stereo {
  const x = input.map((c) => resample(c, pitch)) as Stereo;
  const r = rate / pitch;
  if (Math.abs(r - 1) < 1e-4) return x;
  const size = 2048;
  const hop = size / 2;
  const reach = 480;
  const n = Math.floor(x[0].length / r);
  const out: Stereo = [new Float32Array(n + size), new Float32Array(n + size)];
  const mono = x[0].map((v, i) => v + x[1][i]);
  const win = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  let prev = 0;
  for (let p = 0, k = 0; p < n; p += hop, k++) {
    const want = Math.round(p * r);
    let from = want;
    if (k) {
      // Suite naturelle de la tranche précédente, à retrouver autour de la position voulue
      const next = prev + hop;
      const score = (at: number, skip: number) => {
        let ab = 0;
        let bb = 1e-9;
        for (let i = 0; i < hop; i += skip) {
          const u = mono[next + i] ?? 0;
          const v = mono[at + i] ?? 0;
          ab += u * v;
          bb += v * v;
        }
        return ab / Math.sqrt(bb);
      };
      let top = -Infinity;
      for (let d = -reach; d <= reach; d += 8) {
        const s = score(want + d, 4);
        if (want + d >= 0 && s > top) [top, from] = [s, want + d];
      }
      const around = from;
      top = -Infinity;
      for (let d = -7; d <= 7; d++) {
        const s = score(around + d, 2);
        if (around + d >= 0 && s > top) [top, from] = [s, around + d];
      }
    }
    for (const c of [0, 1])
      for (let i = 0; i < size; i++) out[c][p + i] += (x[c][from + i] ?? 0) * (k || i >= hop ? win[i] : 1);
    prev = from;
  }
  return [out[0].subarray(0, n), out[1].subarray(0, n)];
}

export type Mash = {
  audio: Stereo;
  /** À jouer quand le premier son atteint `out` ; `in` : où serait le second s'il jouait déjà à sa vitesse (peut être négatif) */
  out: number;
  in: number;
  /** Secondes jusqu'à la fin du morceau préparé, et jusqu'au moment où l'instru change */
  len: number;
  turn: number;
  plan: MashPlan;
};

/** Fabrique le passage complet, prêt à être joué entre la fin du premier son et la suite du second */
export function renderMash(plan: MashPlan, a: Edge, b: Edge): Mash {
  const { ratio, beat, bar, first, second } = plan;
  const la = levels(a);
  const lb = levels(b);
  const pre = beat; // un temps du premier son tel quel, pour raccorder
  const post = bar; // une mesure du second tel quel
  const end = first + second;
  // À partir du changement d'instru, tout suit le tempo du second son. Les temps ci-dessous sont comptés en secondes
  // du premier son ; `clock` les traduit en secondes entendues
  const clock = (t: number) => pre + Math.min(t, first) + Math.max(0, t - first) * ratio;
  const len = clock(end + post);
  const turn = first;
  const sr = STEM_RATE;
  const total = Math.round(len * sr);
  const audio: Stereo = [new Float32Array(total), new Float32Array(total)];
  const instru = (e: Edge): Stereo => [e.full[0].map((v, i) => v - e.voice[0][i]), e.full[1].map((v, i) => v - e.voice[1][i])];
  const beatA = instru(a);
  const beatB = instru(b);

  const rms = (x: Stereo, e: Edge, from: number, to: number) => {
    let s = 0;
    const i0 = Math.max(0, Math.round((from - e.from) * sr));
    const i1 = Math.min(x[0].length, Math.round((to - e.from) * sr));
    for (let i = i0; i < i1; i++) s += x[0][i] ** 2 + x[1][i] ** 2;
    return Math.sqrt(s / Math.max(1, i1 - i0));
  };
  /**
   * Pose un extrait : entendu de `on` à `off` (secondes du premier son depuis `plan.out`), où l'instant `at`
   * correspond à la position `pos` de l'extrait.
   */
  const lay = (src: Stereo, e: Edge, own: number, o: { at: number; pos: number; on: number; off: number; gain?: number; pitch?: number; fadeIn?: number; fadeOut?: number }) => {
    const margin = 0.1;
    const from = Math.max(-pre, o.on);
    const to = Math.min(end + post, o.off);
    if (to <= from) return;
    // Un extrait à cheval sur le changement de tempo est fait en deux morceaux
    if (from < turn - 1e-3 && to > turn + 1e-3) {
      lay(src, e, own, { ...o, off: turn, fadeOut: 0.012 });
      return lay(src, e, own, { ...o, on: turn, fadeIn: 0.012 });
    }
    const on = from;
    const off = to;
    const tempo = from < turn - 1e-3 ? 1 : ratio;
    const fadeIn = (o.fadeIn ?? 0.012) * sr;
    const fadeOut = (o.fadeOut ?? 0.012) * sr;
    // Positions dans l'extrait ; `own` : secondes de l'extrait par seconde du premier son
    const p0 = o.pos + (on - margin - o.at) * own;
    const p1 = o.pos + (off + margin - o.at) * own;
    const i0 = Math.round((p0 - e.from) * sr);
    const i1 = Math.round((p1 - e.from) * sr);
    const cut = src.map((c) => {
      const d = new Float32Array(i1 - i0);
      for (let i = Math.max(0, -i0); i < d.length && i0 + i < c.length; i++) d[i] = c[i0 + i];
      return d;
    }) as Stereo;
    const rate = own / tempo;
    const pitch = 2 ** ((o.pitch ?? 0) / 12);
    const y = stretch(cut, rate, pitch);
    const start = Math.round((clock(on) - margin * tempo) * sr);
    const s0 = Math.round(clock(on) * sr);
    const s1 = Math.round(clock(off) * sr);
    for (const c of [0, 1])
      for (let i = Math.max(0, s0 - start); i < y[c].length; i++) {
        const t = start + i;
        if (t >= total || t >= s1 + fadeOut) break;
        const g = Math.min(1, on <= -pre ? 1 : (t - s0) / fadeIn, t <= s1 ? 1 : 1 - (t - s1) / fadeOut);
        audio[c][t] += y[c][i] * g * (o.gain ?? 1);
      }
  };

  const half = beat / 2;
  // Les voix entrent et sortent entre deux mots, à un demi-temps près ; les instrus changent pile sur le temps
  const stopA = la.gap(plan.out, half, half / 2);
  const startB = lb.gap(plan.in + end * ratio, half * ratio, (half / 2) * ratio) / ratio;
  lay(a.full, a, 1, { at: 0, pos: plan.out, on: -pre, off: stopA });
  // Chaque voix garde, sur l'instru de l'autre, la place qu'elle avait sur la sienne
  const clamp = (x: number) => Math.max(0.6, Math.min(1.6, x || 1));
  if (first) {
    lay(beatA, a, 1, { at: 0, pos: plan.out, on: stopA, off: turn });
    const on = lb.gap(plan.in, half * ratio, (half / 2) * ratio) / ratio;
    const off = turn + lb.gap(plan.in + first * ratio, (half / 2) * ratio, half * ratio) / ratio;
    const gain = clamp(rms(beatA, a, plan.out, plan.out + first) / rms(beatB, b, plan.in, plan.in + first * ratio));
    lay(b.voice, b, ratio, { at: 0, pos: plan.in, on: Math.max(on, stopA), off, gain, pitch: -plan.shift, fadeIn: 0.025, fadeOut: 0.06 });
  }
  if (second) {
    const on = turn + la.gap(plan.voiceFrom, half / 2, half / 2);
    const off = Math.min(end + la.gap(plan.voiceFrom + second, half, half / 2), end + startB + 0.03);
    const gain = clamp(rms(beatB, b, plan.in + first * ratio, plan.in + end * ratio) / rms(beatA, a, plan.voiceFrom, plan.voiceFrom + second));
    lay(beatB, b, ratio, { at: 0, pos: plan.in, on: turn, off: end + startB });
    lay(a.voice, a, 1, { at: turn, pos: plan.voiceFrom, on, off, gain, pitch: plan.shift, fadeIn: 0.025, fadeOut: 0.06 });
  } else if (startB > 0) lay(beatB, b, ratio, { at: 0, pos: plan.in, on: end, off: end + startB });
  lay(b.full, b, ratio, { at: 0, pos: plan.in, on: second ? end + startB : Math.max(end, end + startB), off: end + post });

  // Arrondit les pics au lieu de les couper
  for (const c of audio)
    for (let i = 0; i < c.length; i++) {
      const v = Math.abs(c[i]);
      if (v > 0.9) c[i] = Math.sign(c[i]) * (0.9 + 0.1 * Math.tanh((v - 0.9) / 0.1));
    }
  return { audio, out: plan.out - pre, in: plan.in + first * ratio - clock(first), len, turn: clock(first), plan };
}
