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
  /** Vitesse que prend peu à peu le son qui finit avant le mélange, par rapport à la normale */
  bend: number;
  /** Passage à répéter si le son finit trop tôt */
  loop: Loop | null;
  /** Durée d'un temps (pour échanger les basses), en secondes du son qui finit */
  beat: number;
  /** Rythmes des deux sons, pour vérifier le calage à l'écoute */
  grids: [Grid, Grid] | null;
  /** Passage déjà fabriqué (voix et instrus croisées) à jouer à la place d'un mélange en direct */
  mash?: { audio: [Float32Array, Float32Array]; rate: number; turn: number };
  /** Les deux tonalités vont-elles ensemble ? null si inconnu */
  keysMatch: boolean | null;
};

/** Durée choisie selon les deux sons */
export const MIX_AUTO = 0;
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

/** Demi-tons à ajouter au son `a` pour que sa tonalité aille avec celle de `b` : au plus 2, 0 si inconnu */
export function keyShift(a: MixInfo, b: MixInfo): number {
  if (a.key < 0 || b.key < 0) return 0;
  const major = (x: MixInfo) => (x.key < 12 ? x.key : x.key - 12 + 3) + x.tune / 100;
  const diff = major(b) - major(a);
  // Même tonalité, ou voisine d'une quinte
  return [0, 5, 7]
    .map((near) => {
      const d = (((diff - near) % 12) + 12) % 12;
      return d > 6 ? d - 12 : d;
    })
    .sort((x, y) => Math.abs(x) - Math.abs(y))[0];
}

/** Vitesse de `B` par rapport à `A` pour que leurs temps se superposent ; null si l'écart (en logarithme) dépasse `limit` */
export function foldTempo(A: Grid, B: Grid, limit: number): number | null {
  // Un son à 75 peut se caler sur un son à 150 : un temps sur deux
  const ratio = [1, 2, 0.5].map((m) => A.bpm / (B.bpm * m)).sort((x, y) => Math.abs(Math.log(x)) - Math.abs(Math.log(y)))[0];
  return Math.abs(Math.log(ratio)) <= limit ? ratio : null;
}

/** Comment caler le rythme de `B` sur celui de `A` ; null si c'est impossible proprement */
export function beatRatio(A: Grid | null, B: Grid | null, speed: number): { ratio: number; bend: number } | null {
  if (!A || !B || A.conf < MIN_CONF || B.conf < MIN_CONF) return null;
  // Hors vitesse normale la hauteur suit la vitesse : on s'autorise donc moins d'écart
  const limit = speed === 1 ? 0.17 : 0.05;
  const ratio = foldTempo(A, B, limit);
  if (!ratio) return null;
  // Petit écart : seul le son qui arrive s'adapte. Grand écart : chacun fait la moitié du chemin
  return { ratio, bend: Math.abs(Math.log(ratio)) > 0.05 ? 1 / Math.sqrt(ratio) : 1 };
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
  return { kind: "fade", out: end - len, in: into?.start ?? 0, len, ratio: 1, bend: 1, loop: null, beat: 0.5, grids: null, keysMatch: match };
}

/** Passage répété à la fin du son pour laisser au suivant le temps d'arriver : [at - len, at] tourne à partir de `at` */
export type Loop = { at: number; len: number };

/**
 * `dur` : durée du son qui finit ; `seconds` : durée de mélange voulue, ou MIX_AUTO ; `speed` : vitesse de lecture choisie.
 * `simple` : force un simple fondu (quand le calage n'a pas pu se faire à temps) ; `loops` : autorise à répéter un passage.
 */
export function planMix(
  out: MixInfo | null,
  into: MixInfo | null,
  dur: number,
  seconds: number,
  speed = 1,
  { simple = false, loops = false } = {},
): MixPlan | null {
  const auto = seconds === MIX_AUTO;
  const wanted = (auto ? 10 : seconds) * speed;
  const match = out && into ? keysMatch(out, into) : null;
  const plain = () => fade(out, into, dur, auto ? 6 * speed : wanted, match);
  const A = out?.tail;
  const B = into?.head;
  const tempo = beatRatio(A ?? null, B ?? null, speed);
  if (simple || !out || !into || !A || !B || !tempo) return plain();
  const { ratio, bend } = tempo;

  const beat = 60 / A.bpm;
  const barA = 4 * beat;
  const barB = 240 / B.bpm;
  // Des tonalités qui jurent : on mélange deux fois moins longtemps
  const target = match === false ? wanted / 2 : wanted;
  const maxLen = Math.min((out.end - out.start) / 3, (into.end - into.start) / 3);
  const fits = [1, 2, 4, 8, 16]
    .filter((n) => n * barA <= maxLen)
    .sort((x, y) => Math.abs(Math.log((x * barA) / target)) - Math.abs(Math.log((y * barA) / target)));
  // En automatique, la longueur est choisie avec le reste ; sinon c'est la plus proche du réglage
  const near = fits.filter((n) => n * barA >= 3 * speed && n * barA <= (match === false ? 10 : 20) * speed);
  const lengths = auto && near.length ? near : fits.slice(0, 1);
  if (!lengths.length) return plain();

  const tailFrom = out.end - out.tailV.length;
  const voiceOut = (t: number) => sung(mean(out.tailV, tailFrom, t, t + 0.1));
  const levelOut = (t: number) => mean(out.tailE, tailFrom, t, t + 0.1);
  const downbeats = (from: number, to: number) => {
    const list: number[] = [];
    for (let t = A.beat + Math.ceil((from - A.beat) / barA) * barA; t <= to; t += barA) list.push(t);
    return list;
  };
  const middle = Math.max(out.end - EDGE, out.start + (out.end - out.start) / 2);

  // Deux mesures sans voix et bien remplies, près de la fin, peuvent tourner en boucle.
  // Seulement sans étirement du premier son : sa boucle n'aurait pas la même hauteur que lui
  const circles: Loop[] = [];
  const size = 2 * barA;
  if (loops && bend === 1)
    for (const at of downbeats(Math.max(middle, out.end - MAX_CUT) + size, out.end + 0.05)) {
      const spots = Array.from({ length: 8 }, (_, i) => at - size + ((i + 0.5) * size) / 8);
      const quiet = spots.reduce((s, t) => s + voiceOut(t), 0) / 8;
      const full = spots.every((t) => levelOut(t) > 0.5);
      if (quiet < 0.15 && full) circles.push({ at, len: size });
    }

  let best: { score: number; out: number; in: number; len: number; loop: Loop | null } | null = null;
  for (const bars of lengths) {
    const len = bars * barA;
    const lenB = len * ratio;
    const ins: { t: number; n: number }[] = [];
    const firstIn = B.beat + Math.ceil((into.start - 0.06 - B.beat) / barB) * barB;
    for (let n = 0, t = firstIn; t <= into.start + MAX_CUT && t + lenB < into.end; n++, t += barB) if (t >= 0) ins.push({ t, n });
    const starts: { t: number; loop: Loop | null }[] = downbeats(Math.max(out.end - len - MAX_CUT, middle), out.end + beat / 2 - len).map((t) => ({ t, loop: null }));
    // La boucle démarre après au moins une mesure de mélange, pour avoir le temps de la caler
    for (const loop of circles)
      for (let t = loop.at - barA; t > loop.at - len && t >= middle; t -= barA) starts.push({ t, loop });

    const steps = Math.max(4, Math.round(len));
    for (const { t, loop } of starts) {
      // Ce qu'on entend du premier son, boucle comprise
      const line = Array.from({ length: steps }, (_, i) => {
        const a = t + ((i + 0.5) / steps) * len;
        const heard = loop && a > loop.at ? loop.at - loop.len + ((a - loop.at) % loop.len) : a;
        return { voice: voiceOut(heard), level: levelOut(heard) };
      });
      const last = loop ? loop.at : t + len;
      for (const { t: c, n } of ins) {
        let voices = 0;
        let hole = 0;
        line.forEach(({ voice, level }, i) => {
          const x = (i + 0.5) / steps;
          const b = c + x * lenB;
          voices += (voice * sung(mean(into.headV, into.start, b, b + 0.1))) / steps;
          const heard = Math.max(level * Math.cos((x * Math.PI) / 2), mean(into.headE, into.start, b, b + 0.1) * Math.sin((x * Math.PI) / 2));
          hole += Math.max(0, 0.5 - heard) / steps;
        });
        const after = c + lenB;
        const arrive = mean(into.headE, into.start, after, after + 4);
        const rise = arrive - mean(into.headE, into.start, after - 4, after);
        const ending = line.slice(steps / 2);
        const cutWords = ending.reduce((s, x) => s + x.voice, 0) / ending.length;
        const score =
          -4 * voices - // deux chanteurs en même temps
          4 * hole - // passage à vide
          0.8 * cutWords - // paroles coupées
          0.07 * Math.max(0, out.end - last) - // fin du son perdue
          0.07 * Math.max(0, c - into.start) - // début du son perdu
          0.5 * Math.abs(Math.log(len / target)) - // trop court ou trop long
          (c < 1.5 ? 0.2 : 0) - // pas le temps de caler le son en silence avant de l'entendre
          (loop ? 0.3 : 0) + // une boucle ne sert que si elle arrange vraiment les choses
          0.5 * arrive +
          1.2 * Math.max(0, rise) + // le refrain ou le drop tombe pile à la fin du mélange
          (n % 4 === 0 ? 0.25 : 0);
        if (!best || score > best.score + 1e-9) best = { score, out: t, in: c, len, loop };
      }
    }
  }
  if (!best) return plain();
  return { kind: "beat", out: best.out, in: best.in, len: best.len, loop: best.loop, ratio, bend, beat, grids: [A, B], keysMatch: match };
}
