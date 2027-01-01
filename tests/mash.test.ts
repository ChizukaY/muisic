// node --test tests/mash.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../lib/mix/analyze.ts";
import { planMash, renderMash, STEM_EDGE, STEM_RATE, stretch, type Edge, type Stereo } from "../lib/mix/mash.ts";
import { keyShift, keysMatch } from "../lib/mix/plan.ts";
import { synth, type Part } from "./synth.ts";

const full = { drums: true, bass: true, chords: true };
const rapped: Part[] = [{ bars: 4, ...full }, { bars: 20, ...full, voice: true }];

/** Un bout de son, avec sa vraie voix seule */
function make(o: Omit<Parameters<typeof synth>[0], "parts">, side: "head" | "tail", parts = rapped) {
  const s = synth({ ...o, parts });
  const info = analyze(s.mid, s.side);
  const from = Math.round((side === "tail" ? Math.max(0, info.end - STEM_EDGE) : 0) * STEM_RATE);
  const stereo = (p: Part[]) => {
    const x = synth({ ...o, parts: p, rate: STEM_RATE });
    const cut = (sign: number) => x.mid.slice(from, from + STEM_EDGE * STEM_RATE).map((v, i) => 0.6 * (v + sign * x.side[from + i]));
    return [cut(1), cut(-1)] as Stereo;
  };
  const mix = stereo(parts);
  const beat = stereo(parts.map((p) => ({ ...p, voice: false })));
  const voice = mix.map((c, k) => c.map((v, i) => v - beat[k][i])) as Stereo;
  return { info, edge: { from: from / STEM_RATE, full: mix, voice } satisfies Edge };
}
const a = make({ bpm: 92, root: 57, minor: true, offset: 0.3 }, "tail");
const b = make({ bpm: 96, root: 60, minor: true, offset: 0.5 }, "head");
const plan = planMash(a.info, b.info, a.edge, b.edge, 0)!;

const silent = (e: Edge): Edge => ({ ...e, full: e.full.map((c) => new Float32Array(c.length)) as Stereo, voice: e.voice.map((c) => new Float32Array(c.length)) as Stereo });
const only = (e: Edge, what: "voice" | "beat"): Edge =>
  what === "voice" ? { ...e, full: e.voice } : { ...silent(e), full: e.full.map((c, k) => c.map((v, i) => v - e.voice[k][i])) as Stereo };
const rms = (x: Stereo, from: number, to: number) => {
  let s = 0;
  const [i0, i1] = [Math.round(from * STEM_RATE), Math.round(to * STEM_RATE)];
  for (let i = i0; i < i1; i++) s += x[0][i] ** 2;
  return Math.sqrt(s / (i1 - i0));
};

test("le plan tombe sur les temps forts et sur des passages chantés", () => {
  assert.ok(plan && plan.first > 0 && plan.second > 0);
  const off = (x: number, o: number, bar: number) => Math.abs(((((x - o + bar / 2) % bar) + bar) % bar) - bar / 2);
  assert.ok(off(plan.out, 0.3, 240 / 92) < 0.015);
  assert.ok(off(plan.in, 0.5, 240 / 96) < 0.015);
});

test("chaque voix est sur l'instru de l'autre, et jamais deux voix ensemble", () => {
  const play = (x: Edge, y: Edge) => renderMash(plan, x, y).audio;
  const pre = plan.beat;
  const m = plan.beat; // à l'écart des changements
  const one: [number, number] = [pre + m, pre + plan.first - m];
  const two: [number, number] = [pre + plan.first + m, pre + plan.first + plan.second - m];
  const three: [number, number] = [pre + plan.first + plan.second + m, pre + plan.first + plan.second + plan.bar - 0.1];
  const level = (who: Edge, other: "a" | "b") => {
    const audio = other === "b" ? play(who, silent(b.edge)) : play(silent(a.edge), who);
    return [one, two, three].map(([x, y]) => rms(audio, x, y) > 0.005);
  };
  assert.deepEqual(level(only(a.edge, "voice"), "b"), [false, true, false], "voix 1");
  assert.deepEqual(level(only(a.edge, "beat"), "b"), [true, false, false], "instru 1");
  assert.deepEqual(level(only(b.edge, "voice"), "a"), [true, false, true], "voix 2");
  assert.deepEqual(level(only(b.edge, "beat"), "a"), [false, true, true], "instru 2");
});

test("le début et la fin se raccordent aux sons d'origine", () => {
  // Sans étirement, le premier temps et la dernière mesure doivent être les sons d'origine, à l'échantillon près
  const { audio, len } = renderMash({ ...plan, ratio: 1, bend: 1 }, a.edge, b.edge);
  const diff = (e: Edge, pos: number, at: number) => {
    const i0 = Math.round((pos - e.from) * STEM_RATE);
    const t0 = Math.round(at * STEM_RATE);
    let d = 0;
    for (let i = 0; i < STEM_RATE * 0.2; i++) d = Math.max(d, Math.abs(audio[0][t0 + i] - e.full[0][i0 + i]));
    return d;
  };
  assert.ok(diff(a.edge, plan.out - plan.beat, 0) < 0.05);
  const at = len - 0.3;
  assert.ok(diff(b.edge, plan.in + at - plan.beat, at) < 0.15);
  assert.ok(audio[0].every(Number.isFinite) && audio[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0) <= 1);
});

test("rien à croiser si personne ne chante, ou si les tempos ne vont pas", () => {
  assert.equal(planMash(a.info, b.info, a.edge, { ...b.edge, voice: silent(b.edge).voice }, 0)?.first ?? 0, 0);
  assert.equal(planMash(a.info, b.info, { ...a.edge, voice: silent(a.edge).voice }, { ...b.edge, voice: silent(b.edge).voice }, 0), null);
  assert.equal(planMash(a.info, { ...b.info, head: { ...b.info.head!, bpm: 120 } }, a.edge, b.edge, 0), null);
});

test("étirer garde la hauteur, transposer garde la durée", () => {
  const tone = Float32Array.from({ length: STEM_RATE * 2 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / STEM_RATE));
  const freq = (x: Float32Array) => {
    let n = 0;
    for (let i = 4410; i < x.length - 8820; i++) if (x[i] <= 0 && x[i + 1] > 0) n++;
    return (n * STEM_RATE) / (x.length - 13230);
  };
  const slow = stretch([tone, tone], 0.93)[0];
  assert.ok(Math.abs(slow.length / tone.length - 1 / 0.93) < 0.01 && Math.abs(freq(slow) - 440) < 4, `${freq(slow)}`);
  const up = stretch([tone, tone], 1, 2 ** (2 / 12))[0];
  assert.ok(Math.abs(up.length / tone.length - 1) < 0.01 && Math.abs(freq(up) - 493.9) < 4, `${freq(up)}`);
});

test("la transposition rend les tonalités compatibles, de 2 demi-tons au plus", () => {
  for (let x = 0; x < 12; x++)
    for (let y = 0; y < 12; y++) {
      const k = (key: number) => ({ ...a.info, key, tune: 0 });
      const s = keyShift(k(x), k(y));
      assert.ok(Math.abs(s) <= 2);
      assert.ok(keysMatch(k((x + s + 12) % 12), k(y)), `${x} ${y} ${s}`);
    }
});
