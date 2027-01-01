// node --test tests/mix.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../lib/mix/analyze.ts";
import { keysMatch, MIX_AUTO, planMix } from "../lib/mix/plan.ts";
import { synth, type Part } from "./synth.ts";

const full = { drums: true, bass: true, chords: true };
const parts: Part[] = [{ bars: 8, drums: true }, { bars: 16, ...full, voice: true }, { bars: 8, ...full }, { bars: 8, drums: true, bass: true }];
const make = (o: Omit<Parameters<typeof synth>[0], "parts">, p = parts) => {
  const s = synth({ ...o, parts: p });
  return analyze(s.mid, s.side);
};
const a = make({ bpm: 124, root: 57, minor: true, offset: 0.3 });
const b = make({ bpm: 128, root: 60, offset: 0.8 });

for (const [bpm, offset, kicks] of [[87.3, 1.234, [0, 1, 2, 3]], [140, 0.2, [0, 2.5]], [172.5, 0.05, [0, 2.5]], [156.75, 0.5, [0, 1.5, 3]]] as const)
  test(`tempo et premier temps à ${bpm} BPM`, () => {
    const i = make({ bpm, root: 62, offset, kicks: [...kicks] });
    for (const g of [i.head, i.tail]) {
      assert.ok(g && g.conf > 0.6);
      assert.ok(Math.abs(g.bpm / bpm - 1) < 0.001, `${g.bpm}`);
      const bar = 240 / bpm;
      const off = (((g.beat - offset + bar / 2) % bar) + bar) % bar - bar / 2;
      assert.ok(Math.abs(off) < 0.015, `décalage ${off}`);
    }
  });

test("du bruit sans rythme donne un simple fondu", () => {
  let seed = 1;
  const noise = new Float32Array(22050 * 60).map(() => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.2);
  const n = analyze(noise, new Float32Array(noise.length));
  assert.equal(planMix(a, n, a.dur, 10)?.kind, "fade");
});

test("silence et fichier minuscule ne plantent pas", () => {
  for (const len of [0, 100, 22050 * 30]) {
    const i = analyze(new Float32Array(len), new Float32Array(len));
    planMix(i, i, i.dur, 10);
  }
});

test("le mélange tombe sur les temps forts des deux sons", () => {
  const p = planMix(a, b, a.dur, 8)!;
  assert.equal(p.kind, "beat");
  assert.ok(Math.abs(p.ratio - 124 / 128) < 1e-3);
  const phase = (x: number, off: number, bar: number) => Math.abs(((((x - off + bar / 2) % bar) + bar) % bar) - bar / 2);
  assert.ok(phase(p.out, 0.3, 240 / 124) < 0.015);
  assert.ok(phase(p.in, 0.8, 240 / 128) < 0.015);
  assert.ok(p.out + p.len <= a.end + 0.3 && p.in >= 0);
});

test("les voix ne se superposent pas quand on peut l'éviter", () => {
  // Chantés d'un bout à l'autre, sauf l'intro du second
  const sungOut = make({ bpm: 124, root: 57, minor: true }, [{ bars: 12, ...full }, { bars: 20, ...full, voice: true }]);
  const late = make({ bpm: 124, root: 57, minor: true }, [{ bars: 6, ...full }, { bars: 24, ...full, voice: true }, { bars: 4, ...full }]);
  const p = planMix(sungOut, late, sungOut.dur, 8)!;
  assert.equal(p.kind, "beat");
  assert.ok(p.in + p.len <= 6 * (240 / 124) + 0.5, `entrée à ${p.in}, ${p.len} s`);
});

test("la durée automatique reste raisonnable et rapide à calculer", () => {
  const t = performance.now();
  const p = planMix(a, b, a.dur, MIX_AUTO, 1, { loops: true })!;
  assert.ok(performance.now() - t < 150);
  assert.ok(p.kind === "beat" && p.len >= 3 && p.len <= 20, `${p.len}`);
});

test("grand écart de tempo : chaque son fait la moitié du chemin", () => {
  const p = planMix(a, { ...b, head: { ...b.head!, bpm: 138 } }, a.dur, 8)!;
  assert.equal(p.kind, "beat");
  assert.ok(Math.abs(p.bend * 124 - p.bend * p.ratio * 138) < 0.01);
  assert.ok(p.bend > 1 && p.bend < 1.07 && p.bend * p.ratio > 0.93);
  assert.equal(planMix(a, { ...b, head: { ...b.head!, bpm: 138 } }, a.dur, 8, 1.15)!.kind, "fade");
});

test("fin instrumentale trop courte et suivant chanté d'entrée : on boucle la fin", () => {
  const o = { bpm: 124, root: 57, minor: true };
  const short = make(o, [{ bars: 8, ...full }, { bars: 20, ...full, voice: true }, { bars: 2, ...full }]);
  const sungAll = make(o, [{ bars: 20, ...full, voice: true }, { bars: 12, ...full }]);
  const p = planMix(short, sungAll, short.dur, 8, 1, { loops: true })!;
  assert.ok(p.loop, "pas de boucle");
  const bar = 240 / 124;
  assert.ok(p.loop.at - p.loop.len >= 28 * bar - 0.1, `boucle prise trop tôt : ${p.loop.at}`);
  assert.ok(p.out < p.loop.at && p.out + p.len > p.loop.at);
  assert.equal(planMix(short, sungAll, short.dur, 8)!.loop, null);
});

test("tempos trop différents : simple fondu, doubles : calés", () => {
  assert.equal(planMix(a, { ...b, head: { bpm: 100, beat: 0, conf: 1, shape: "" } }, a.dur, 8)?.kind, "fade");
  assert.ok(Math.abs(planMix(a, { ...b, head: { bpm: 62, beat: 0, conf: 1, shape: "" } }, a.dur, 8)!.ratio - 1) < 0.001);
});

test("tonalités", () => {
  const k = (key: number, tune = 0) => ({ ...a, key, tune });
  assert.equal(keysMatch(k(0), k(21)), true); // do majeur et la mineur
  assert.equal(keysMatch(k(0), k(7)), true); // quinte
  assert.equal(keysMatch(k(0), k(6)), false);
  assert.equal(keysMatch(k(0), k(0, 45)), false); // désaccordés
  assert.equal(keysMatch(k(11, 48), k(0, -48)), true); // presque la même hauteur
  assert.equal(keysMatch(k(-1), k(0)), null);
});
