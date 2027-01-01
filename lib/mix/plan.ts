// Choisit où et comment enchaîner deux sons, à partir de leurs analyses.
import { EDGE, type Grid, type MixInfo } from "./analyze.ts";

export type MixPlan = {
  /** « beat » : tempos calés ; « fade » : simple fondu */
  kind: "beat" | "fade";
  /** Position, dans le son qui finit, où le mélange commence */
  out: number;
  /** Position, dans le son qui arrive, entendue à ce moment-là */
  in: number;
  /** Durée du mélange, en secondes du son qui finit */
  len: number;
  /** Vitesse du son qui arrive par rapport à celui qui finit */
  ratio: number;
  /** Durée d'un temps (pour échanger les basses), en secondes du son qui finit */
  beat: number;
  /** Rythmes des deux sons, pour vérifier le calage à l'écoute */
  grids: [Grid, Grid] | null;
  /** Les deux tonalités vont-elles ensemble ? null si inconnu */
  keysMatch: boolean | null;
};

export const MIX_MIN = 4;
export const MIX_MAX = 20;
const MIN_CONF = 0.4;
/** Ce qu'on accepte de couper à la fin d'un son ou au début du suivant */
const MAX_CUT = 20;

/** Tonalités compatibles : identiques, relatives ou voisines d'une quinte (la « roue Camelot » des DJ) */
export function keysMatch(a: MixInfo, b: MixInfo): boolean | null {
  if (a.key < 0 || b.key < 0) return null;
  // Tout est ramené à la tonalité majeure relative, sur une échelle continue pour tenir compte du diapason
  const major = (x: MixInfo) => (x.key < 12 ? x.key : x.key - 12 + 3) + x.tune / 100;
  const diff = major(b) - major(a);
  const semis = Math.round(diff);
  if (Math.abs(diff - semis) > 0.35) return false;
  const fifths = (((semis * 7) % 12) + 12) % 12;
  const near = Math.min(fifths, 12 - fifths);
  return near === 0 || (near === 1 && a.key < 12 === b.key < 12);
}

/** Moyenne (0 à 1) d'une courbe « un chiffre par seconde » qui commence à `from` */
function mean(curve: string, from: number, a: number, b: number): number {
  let sum = 0;
  let n = 0;
  for (let i = Math.max(0, Math.floor(a - from)); i < Math.min(curve.length, Math.ceil(b - from)); i++, n++) sum += Number(curve[i]) / 9;
  return n ? sum / n : 0;
}

// En dessous de ce niveau, ce sont plus probablement des instruments qu'une voix
const sung = (v: number) => Math.max(0, (v - 0.4) / 0.6);

function fade(out: MixInfo | null, into: MixInfo | null, dur: number, seconds: number, match: boolean | null): MixPlan | null {
  const end = out ? out.end : dur;
  const len = Math.min(seconds, 8, end / 4, (into ? into.end - into.start : Infinity) / 4);
  if (!(len > 0.5)) return null;
  return { kind: "fade", out: end - len, in: into?.start ?? 0, len, ratio: 1, beat: 0.5, grids: null, keysMatch: match };
}

/**
 * `dur` : durée du son qui finit ; `seconds` : durée de mélange voulue ; `speed` : vitesse de lecture choisie ;
 * `simple` : force un simple fondu (quand le calage n'a pas pu se faire à temps).
 */
export function planMix(out: MixInfo | null, into: MixInfo | null, dur: number, seconds: number, speed = 1, simple = false): MixPlan | null {
  const wanted = seconds * speed;
  const match = out && into ? keysMatch(out, into) : null;
  const plain = () => fade(out, into, dur, wanted, match);
  const A = out?.tail;
  const B = into?.head;
  if (simple || !out || !into || !A || !B || A.conf < MIN_CONF || B.conf < MIN_CONF) return plain();

  // Un son à 75 peut se caler sur un son à 150 : un temps sur deux
  // Hors vitesse normale la hauteur suit la vitesse : on s'autorise donc moins d'écart
  const limit = speed === 1 ? 0.1 : 0.05;
  const ratio = [1, 2, 0.5].map((m) => A.bpm / (B.bpm * m)).find((r) => Math.abs(r - 1) <= limit);
  if (!ratio) return plain();

  const beat = 60 / A.bpm;
  const barA = 4 * beat;
  const barB = 240 / B.bpm;
  // Des tonalités qui jurent : on mélange deux fois moins longtemps
  const target = match === false ? wanted / 2 : wanted;
  const maxLen = Math.min((out.end - out.start) / 3, ((into.end - into.start) / 3) * 1);
  const bars = [1, 2, 4, 8, 16]
    .filter((n) => n * barA <= maxLen)
    .sort((x, y) => Math.abs(Math.log((x * barA) / target)) - Math.abs(Math.log((y * barA) / target)))[0];
  if (!bars) return plain();
  const len = bars * barA;
  const lenB = len * ratio;

  const tailFrom = out.end - out.tailV.length;
  const outs: number[] = [];
  const firstOut = Math.max(out.end - len - MAX_CUT, out.end - EDGE, out.start + (out.end - out.start) / 2);
  for (let t = A.beat + Math.ceil((firstOut - A.beat) / barA) * barA; t + len <= out.end + beat / 2; t += barA) outs.push(t);
  const ins: { t: number; n: number }[] = [];
  const firstIn = B.beat + Math.ceil((into.start - 0.06 - B.beat) / barB) * barB;
  for (let n = 0, t = firstIn; t <= into.start + MAX_CUT && t + lenB < into.end; n++, t += barB) if (t >= 0) ins.push({ t, n });

  let best: { score: number; out: number; in: number } | null = null;
  for (const t of outs)
    for (const { t: c, n } of ins) {
      let voices = 0;
      let hole = 0;
      const steps = Math.max(4, Math.round(len));
      for (let i = 0; i < steps; i++) {
        const x = (i + 0.5) / steps;
        const a = t + x * len;
        const b = c + x * lenB;
        voices += (sung(mean(out.tailV, tailFrom, a, a + 0.1)) * sung(mean(into.headV, into.start, b, b + 0.1))) / steps;
        const heard = Math.max(mean(out.tailE, tailFrom, a, a + 0.1) * Math.cos((x * Math.PI) / 2), mean(into.headE, into.start, b, b + 0.1) * Math.sin((x * Math.PI) / 2));
        hole += Math.max(0, 0.5 - heard) / steps;
      }
      const after = c + lenB;
      const arrive = mean(into.headE, into.start, after, after + 4);
      const rise = arrive - mean(into.headE, into.start, after - 4, after);
      const cutWords = sung(mean(out.tailV, tailFrom, t + len / 2, t + len));
      const score =
        -4 * voices - // deux chanteurs en même temps
        4 * hole - // passage à vide
        0.8 * cutWords - // paroles coupées
        0.07 * Math.max(0, out.end - t - len) - // fin du son perdue
        0.07 * Math.max(0, c - into.start) + // début du son perdu
        0.5 * arrive +
        1.2 * Math.max(0, rise) + // le refrain ou le drop tombe pile à la fin du mélange
        (n % 4 === 0 ? 0.25 : 0);
      if (!best || score > best.score + 1e-9) best = { score, out: t, in: c };
    }
  if (!best) return plain();
  return { kind: "beat", out: best.out, in: best.in, len, ratio, beat, grids: [A, B], keysMatch: match };
}
