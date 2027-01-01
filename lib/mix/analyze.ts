// Analyse d'un son pour le « Mix auto » : tempo, temps forts, tonalité, énergie et voix au début et à la fin.
// Fonctions pures (pas de navigateur) : elles tournent dans un worker et se testent avec node.

/** Grille rythmique d'une partie du son : `beat` est l'instant d'un premier temps de mesure, en secondes */
export type Grid = {
  bpm: number;
  beat: number;
  conf: number;
  /** Force des attaques au fil d'un temps, un chiffre par 1/32 : sert à reconnaître le rythme à l'écoute */
  shape: string;
};

export type MixInfo = {
  v: number;
  dur: number;
  /** Début et fin réels, sans les silences */
  start: number;
  end: number;
  /** Rythme du début et de la fin, null s'il n'est pas assez régulier */
  head: Grid | null;
  tail: Grid | null;
  /** 0-11 : do à si majeur, 12-23 : do à si mineur, -1 : inconnue */
  key: number;
  /** Écart au diapason en centièmes de demi-ton (fréquent sur les sons accélérés ou ralentis) */
  tune: number;
  /** Énergie et présence de voix, un chiffre de 0 à 9 par seconde : depuis `start`, et jusqu'à `end` */
  headE: string;
  headV: string;
  tailE: string;
  tailV: string;
};

/** À augmenter quand l'analyse change : les anciens résultats sont alors recalculés */
export const ANALYSIS_VERSION = 1;
export const ANALYSIS_RATE = 22050;
/** Durée décrite au début et à la fin, en secondes */
export const EDGE = 60;

const N = 1024;
const HOP = 256;
const FPS = ANALYSIS_RATE / HOP;
/** Nombre de cases dans un temps, pour Grid.shape */
export const SHAPE = 32;

// Bandes de fréquences, de plus en plus larges vers l'aigu
const BANDS = 24;
const EDGES = Array.from({ length: BANDS + 1 }, (_, i) => Math.round(2 * 240 ** (i / BANDS)));
const LOW_BANDS = EDGES.filter((k) => k < (150 * N) / ANALYSIS_RATE).length;

/** Niveau de chaque bande, à partir des amplitudes de la FFT */
function toBands(M: Float32Array): Float32Array {
  const out = new Float32Array(BANDS);
  for (let j = 0; j < BANDS; j++) {
    let s = 0;
    const k1 = Math.max(EDGES[j + 1], EDGES[j] + 1);
    for (let k = EDGES[j]; k < k1; k++) s += M[k];
    out[j] = Math.log1p(s / (k1 - EDGES[j]));
  }
  return out;
}

/** Force de l'attaque entre deux instants : ce qui augmente, en tout et dans les basses */
function attack(bands: Float32Array, prev: Float32Array): { all: number; low: number } {
  let all = 0;
  let low = 0;
  for (let j = 0; j < BANDS; j++) {
    const d = Math.max(0, bands[j] - prev[j]);
    all += d;
    if (j < LOW_BANDS) low += d;
  }
  return { all: all / BANDS + low / 8, low };
}

/** Attaques d'un court extrait à environ ANALYSIS_RATE, pour suivre un son pendant qu'il joue */
export function makeOnsets(hop: number) {
  const fft = makeFft(N);
  const win = hann(N);
  const lag = Math.round((2 * HOP) / hop);
  /** Renvoie la position (en échantillons) et la force de chaque attaque */
  return (x: Float32Array): [number, number][] => {
    const past: Float32Array[] = [];
    const out: [number, number][] = [];
    for (let p = 0; p + N <= x.length; p += hop) {
      const re = new Float32Array(N);
      const im = new Float32Array(N);
      for (let i = 0; i < N; i++) re[i] = x[p + i] * win[i];
      fft(re, im);
      const M = new Float32Array(N / 2);
      for (let k = 1; k < N / 2; k++) M[k] = Math.hypot(re[k], im[k]);
      past.push(toBands(M));
      const prev = past[past.length - 1 - lag];
      if (prev) out.push([p + N / 2, attack(past[past.length - 1], prev).all]);
    }
    return out;
  };
}

/** Range une attaque dans les cases d'un temps, en la partageant entre les deux plus proches */
export function foldInto(sum: Float32Array, weight: Float32Array, beats: number, value: number) {
  const x = (beats - Math.floor(beats)) * SHAPE;
  const i = Math.floor(x);
  const f = x - i;
  sum[i % SHAPE] += value * (1 - f);
  weight[i % SHAPE] += 1 - f;
  sum[(i + 1) % SHAPE] += value * f;
  weight[(i + 1) % SHAPE] += f;
}

/** FFT complexe sur place ; `n` est une puissance de 2 */
function makeFft(n: number) {
  const cos = new Float32Array(n / 2);
  const sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 1; i < n; i++) rev[i] = (rev[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0);
  return (re: Float32Array, im: Float32Array) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j <= i) continue;
      const a = re[i];
      re[i] = re[j];
      re[j] = a;
      const b = im[i];
      im[i] = im[j];
      im[j] = b;
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2;
      const stepN = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += stepN) {
          const p = i + j;
          const q = p + half;
          const tr = re[q] * cos[k] + im[q] * sin[k];
          const ti = im[q] * cos[k] - re[q] * sin[k];
          re[q] = re[p] - tr;
          im[q] = im[p] - ti;
          re[p] += tr;
          im[p] += ti;
        }
      }
    }
  };
}

function hann(n: number) {
  return Float32Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
}

const at = (env: Float32Array, x: number) => {
  const i = Math.floor(x);
  return i < 0 || i + 1 >= env.length ? 0 : env[i] + (env[i + 1] - env[i]) * (x - i);
};

/** Retire la moyenne locale et ne garde que ce qui dépasse, pour que les attaques ressortent à tout niveau */
function sharpen(env: Float32Array): Float32Array {
  const r = Math.round(FPS * 0.4);
  const out = new Float32Array(env.length);
  let sum = 0;
  for (let i = 0; i < Math.min(r, env.length); i++) sum += env[i];
  let max = 0;
  for (let i = 0; i < env.length; i++) {
    if (i + r < env.length) sum += env[i + r];
    if (i - r - 1 >= 0) sum -= env[i - r - 1];
    const n = Math.min(env.length - 1, i + r) - Math.max(0, i - r) + 1;
    out[i] = Math.max(0, env[i] - sum / n);
    max = Math.max(max, out[i]);
  }
  return out;
}

function findGrid(flux: Float32Array, env: Float32Array, low: Float32Array, tone: Float32Array[], from: number, to: number): Grid | null {
  const a = Math.max(0, Math.round(from * FPS));
  const b = Math.min(env.length, Math.round(to * FPS));
  const len = b - a;
  if (len < FPS * 12) return null;
  const raw = env.subarray(a, b);
  // Léger lissage : un batteur humain n'est jamais pile sur la grille
  const e = new Float32Array(len);
  let mean = 0;
  for (let i = 0; i < len; i++) {
    e[i] = 0.25 * (raw[i - 1] ?? 0) + 0.5 * raw[i] + 0.25 * (raw[i + 1] ?? 0);
    mean += e[i] / len;
  }
  let variance = 0;
  for (let i = 0; i < len; i++) variance += (e[i] - mean) ** 2 / len;
  const sd = Math.sqrt(variance);
  if (sd < 1e-6) return null;

  // Peigne : force moyenne des attaques aux instants d'un tempo et d'un décalage donnés
  const comb = (bpm: number, phase: number) => {
    const period = (60 * FPS) / bpm;
    let s = 0;
    let n = 0;
    for (let x = phase; x < len - 1; x += period, n++) s += at(e, x);
    return n ? ((s / n - mean) / sd) * Math.sqrt(n) : 0;
  };
  const best = (lo: number, hi: number, step: number, phaseStep: number, weight: (bpm: number) => number) => {
    let top = { bpm: 0, phase: 0, score: -Infinity, z: 0 };
    for (let bpm = lo; bpm <= hi; bpm += step) {
      const period = (60 * FPS) / bpm;
      const w = weight(bpm);
      for (let p = 0; p < period; p += phaseStep) {
        // Les contretemps comptent aussi, sinon un tempo aux trois quarts du vrai peut l'emporter
        const z = comb(bpm, p) + 0.5 * comb(bpm, (p + period / 2) % period);
        if (z * w > top.score) top = { bpm, phase: p, score: z * w, z };
      }
    }
    return top;
  };
  // Les tempos proches de 125 sont les plus courants : ça départage simple et double tempo
  const prior = (bpm: number) => Math.exp(-0.5 * (Math.log2(bpm / 125) / 0.8) ** 2);
  const rough = best(70, 180, 0.15, 1, prior);
  const fine = best(rough.bpm - 0.2, rough.bpm + 0.2, 0.01, 0.25, () => 1);
  // Beaucoup de sons sont faits sur ordinateur, à un tempo entier : on s'y cale si le rythme colle aussi bien
  const whole = Math.round(fine.bpm);
  let { bpm, phase, z } = fine;
  if (whole !== bpm && Math.abs(whole - bpm) < 0.06) {
    const w = best(whole, whole, 1, 0.25, () => 1);
    if (w.z > z * 0.98) ({ bpm, phase, z } = w);
  }
  const period = (60 * FPS) / bpm;
  const beats = Math.floor((len - 1 - phase) / period);
  const contrast = comb(bpm, phase) / Math.sqrt(beats + 1); // en écarts-types au-dessus de la moyenne
  // Régularité : chaque quart de la zone doit confirmer la même grille
  let steady = 0;
  for (let q = 0; q < 4; q++) {
    const i0 = Math.floor((q * beats) / 4);
    const i1 = Math.floor(((q + 1) * beats) / 4);
    let on = 0;
    let off = 0;
    for (let i = i0; i < i1; i++) {
      on += at(e, phase + i * period);
      off += at(e, phase + (i + 0.37) * period);
    }
    if (on > off * 1.25) steady++;
  }
  const conf = Math.max(0, Math.min(1, (contrast - 0.35) / 1.1)) * (steady / 4);

  // Premier temps de la mesure : basses les plus fortes et changements d'accords
  const score = [0, 0, 0, 0];
  const lowAt: number[] = [];
  const change: number[] = [];
  // Notes tenues pendant un temps : le minimum de deux moitiés efface les coups de batterie
  const held = (from: number) => {
    const size = tone[0]?.length ?? 0;
    const half = (k0: number, k1: number) => {
      const out = new Float32Array(size);
      for (let i = Math.max(0, Math.round(from + k0 * period)); i < Math.min(tone.length, Math.round(from + k1 * period)); i++)
        for (let k = 0; k < size; k++) out[k] += tone[i][k];
      return out;
    };
    const u = half(0.2, 0.55);
    const v = half(0.55, 0.9);
    return u.map((x, k) => Math.min(x, v[k]));
  };
  const chords = Array.from({ length: beats + 1 }, (_, i) => held(a + phase + (i - 1) * period));
  for (let i = 0; i < beats; i++) {
    const x = a + phase + i * period;
    lowAt.push(Math.max(at(low, x - 1), at(low, x), at(low, x + 1)));
    const p = chords[i];
    const n = chords[i + 1];
    let dot = 0;
    let pp = 0;
    let nn = 0;
    for (let k = 0; k < p.length; k++) {
      dot += p[k] * n[k];
      pp += p[k] * p[k];
      nn += n[k] * n[k];
    }
    change.push(pp && nn ? 1 - dot / Math.sqrt(pp * nn) : 0);
  }
  const scale = (v: number[]) => v.reduce((s, x) => s + x, 0) / (v.length || 1) || 1;
  const lowMean = scale(lowAt);
  const changeMean = scale(change);
  for (let i = 0; i < beats; i++) score[i % 4] += lowAt[i] / lowMean + 1.5 * (change[i] / changeMean);
  const first = score.indexOf(Math.max(...score));

  const beat = (a + phase + first * period) / FPS + N / 2 / ANALYSIS_RATE;
  const sum = new Float32Array(SHAPE);
  const weight = new Float32Array(SHAPE);
  for (let i = a; i < b; i++) foldInto(sum, weight, (i - a - phase) / period, flux[i]);
  const mean32 = sum.map((v, i) => v / (weight[i] || 1));
  const lo = Math.min(...mean32);
  const hi = Math.max(...mean32);
  const shape = digits(Array.from(mean32, (v) => (v - lo) / (hi - lo || 1)));
  return { bpm: round(bpm, 3), beat: round(beat, 3), conf: round(conf, 2), shape };
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

// Profils de Krumhansl : poids de chaque note dans une tonalité majeure ou mineure
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function findKey(mid: Float32Array, start: number, end: number): { key: number; tune: number } {
  const size = 8192;
  const fft = makeFft(size);
  const win = hann(size);
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  const from = Math.round(start * ANALYSIS_RATE);
  const to = Math.min(mid.length, Math.round(end * ANALYSIS_RATE)) - size;
  if (to <= from) return { key: -1, tune: 0 };
  const hop = Math.max(size / 2, Math.floor((to - from) / 400));
  // Notes trouvées : hauteur en demi-tons (avec décimales) et poids
  const notes: [number, number][] = [];
  for (let p = from; p < to; p += hop) {
    for (let i = 0; i < size; i++) {
      re[i] = mid[p + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    const lo = Math.ceil((65 * size) / ANALYSIS_RATE);
    const hi = Math.floor((2000 * size) / ANALYSIS_RATE);
    const mag = (k: number) => Math.hypot(re[k], im[k]);
    let peak = 0;
    for (let k = lo; k < hi; k++) peak = Math.max(peak, mag(k));
    if (peak < 1e-3) continue;
    for (let k = lo; k < hi; k++) {
      const m = mag(k);
      if (m < peak * 0.05) continue;
      const l = mag(k - 1);
      const r = mag(k + 1);
      if (m < l || m <= r) continue;
      const d = (0.5 * (Math.log(l + 1e-9) - Math.log(r + 1e-9))) / (Math.log(l + 1e-9) - 2 * Math.log(m + 1e-9) + Math.log(r + 1e-9));
      const freq = ((k + d) * ANALYSIS_RATE) / size;
      notes.push([69 + 12 * Math.log2(freq / 440), Math.sqrt(m / peak)]);
    }
  }
  if (notes.length < 50) return { key: -1, tune: 0 };
  let x = 0;
  let y = 0;
  for (const [n, w] of notes) {
    x += w * Math.cos(2 * Math.PI * n);
    y += w * Math.sin(2 * Math.PI * n);
  }
  const tune = Math.atan2(y, x) / (2 * Math.PI);
  const chroma = new Array<number>(12).fill(0);
  for (const [n, w] of notes) chroma[(((Math.round(n - tune) % 12) + 12) % 12)] += w;

  const corr = (profile: number[], shift: number) => {
    const ma = chroma.reduce((s, v) => s + v, 0) / 12;
    const mb = profile.reduce((s, v) => s + v, 0) / 12;
    let ab = 0;
    let aa = 0;
    let bb = 0;
    for (let i = 0; i < 12; i++) {
      const u = chroma[(i + shift) % 12] - ma;
      const v = profile[i] - mb;
      ab += u * v;
      aa += u * u;
      bb += v * v;
    }
    return ab / (Math.sqrt(aa * bb) || 1);
  };
  let key = -1;
  let top = 0.45; // en dessous, pas de tonalité claire (percussions, bruit)
  for (let s = 0; s < 24; s++) {
    const c = corr(s < 12 ? MAJOR : MINOR, s % 12);
    if (c > top) [top, key] = [c, s];
  }
  return { key, tune: Math.round(tune * 100) };
}

const digits = (v: number[]) => v.map((x) => Math.max(0, Math.min(9, Math.round(x * 9)))).join("");

/** `mid` = (gauche + droite) / 2, `side` = (gauche - droite) / 2, à ANALYSIS_RATE */
export function analyze(mid: Float32Array, side: Float32Array): MixInfo {
  const dur = mid.length / ANALYSIS_RATE;
  const frames = Math.max(0, Math.floor((mid.length - N) / HOP) + 1);
  const fft = makeFft(N);
  const win = hann(N);
  const re = new Float32Array(N);
  const im = new Float32Array(N);

  const hz = (f: number) => Math.round((f * N) / ANALYSIS_RATE);
  const [vLo, vHi] = [hz(300), hz(3400)];
  const TONE0 = hz(120);
  const TONES = 56;

  const env = new Float32Array(frames);
  const low = new Float32Array(frames);
  const level = new Float32Array(frames);
  const voice = new Float32Array(frames);
  const tone: Float32Array[] = [];
  const history: Float32Array[] = [];

  for (let f = 0; f < frames; f++) {
    const p = f * HOP;
    for (let i = 0; i < N; i++) {
      re[i] = mid[p + i] * win[i];
      im[i] = side[p + i] * win[i];
    }
    fft(re, im);
    // Deux signaux réels en une seule FFT : on les sépare par symétrie
    const M = new Float32Array(N / 2);
    let total = 0;
    let vm = 0;
    let vs = 0;
    for (let k = 1; k < N / 2; k++) {
      const a = re[k];
      const b = im[k];
      const c = re[N - k];
      const d = im[N - k];
      const m = ((a + c) ** 2 + (b - d) ** 2) / 4;
      const s = ((b + d) ** 2 + (a - c) ** 2) / 4;
      M[k] = Math.sqrt(m);
      total += m + s;
      if (k >= vLo && k < vHi) {
        vm += m;
        vs += s;
      }
    }
    level[f] = total;
    // Une voix est au centre et occupe les médiums
    voice[f] = total > 1e-4 ? (Math.max(0, vm - vs) / total) * Math.sqrt(vm) : 0;
    tone.push(M.slice(TONE0, TONE0 + TONES));

    const bands = toBands(M);
    const prev = history[f - 2];
    if (prev) ({ all: env[f], low: low[f] } = attack(bands, prev));
    history.push(bands);
  }

  // Silences : plus de 40 dB sous le niveau habituel
  const sorted = Float32Array.from(level).sort();
  const loud = sorted[Math.floor(frames * 0.8)] || 0;
  let i0 = 0;
  let i1 = frames - 1;
  while (i0 < i1 && level[i0] < loud * 1e-4) i0++;
  while (i1 > i0 && level[i1] < loud * 1e-4) i1--;
  const start = frames ? (i0 * HOP + (i0 ? N / 2 : 0)) / ANALYSIS_RATE : 0;
  const end = frames ? Math.min(dur, (i1 * HOP + N) / ANALYSIS_RATE) : dur;

  const perSecond = (v: Float32Array, from: number, count: number) =>
    Array.from({ length: count }, (_, s) => {
      const a = Math.max(0, Math.round((from + s) * FPS));
      const b = Math.min(frames, Math.round((from + s + 1) * FPS));
      let sum = 0;
      for (let i = a; i < b; i++) sum += v[i];
      return b > a ? sum / (b - a) : 0;
    });
  const all = Math.max(1, Math.floor(end - start));
  const top = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length * 0.9)] || 1;
  const levelTop = top(perSecond(level, start, all));
  const voiceTop = top(perSecond(voice, start, all));
  const count = Math.min(EDGE, all);
  // Échelle en décibels pour l'énergie : 9 = passage le plus fort, 0 = 27 dB en dessous
  const energy = (from: number) => digits(perSecond(level, from, count).map((x) => 1 + Math.log10(x / levelTop + 1e-9) / 2.7));
  const voices = (from: number) => digits(perSecond(voice, from, count).map((x) => x / voiceTop));

  const sharp = sharpen(env);
  const lowSharp = sharpen(low);
  return {
    v: ANALYSIS_VERSION,
    dur: round(dur, 2),
    start: round(start, 2),
    end: round(end, 2),
    head: findGrid(env, sharp, lowSharp, tone, start, Math.min(end, start + EDGE)),
    tail: findGrid(env, sharp, lowSharp, tone, Math.max(start, end - EDGE), end),
    ...findKey(mid, start, end),
    headE: energy(start),
    headV: voices(start),
    tailE: energy(end - count),
    tailV: voices(end - count),
  };
}
