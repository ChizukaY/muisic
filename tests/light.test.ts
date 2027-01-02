// node --test tests/light.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIGHT_SHAPE, separateLight } from "../lib/mix/light.ts";
import type { Stereo } from "../lib/mix/mash.ts";

const SR = 44100;
const tone = (hz: number, g: number) => Float32Array.from({ length: SR * 14 }, (_, i) => g * Math.sin((2 * Math.PI * hz * i) / SR));
const add = (a: Float32Array, b: Float32Array) => a.map((v, i) => v + b[i]);
const voice: Stereo = [tone(880, 0.3), tone(660, 0.2)];
const beat: Stereo = [tone(110, 0.4), tone(165, 0.4)];
const full: Stereo = [add(voice[0], beat[0]), add(voice[1], beat[1])];
const size = LIGHT_SHAPE.reduce((a, b) => a * b);
const worst = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

test("tout à la voix : le son ressort intact, sur les deux canaux", async () => {
  const out = await separateLight(full, async (x) => [x, new Float32Array(size)]);
  for (const c of [0, 1]) assert.ok(worst(out[c], full[c]) < 1e-3, `${worst(out[c], full[c])}`);
});

test("chaque canal garde son propre masque", async () => {
  // Un réseau parfait : tout ce qui dépasse 400 Hz est la voix
  const cut = Math.round((400 * 4096) / SR);
  const out = await separateLight(full, async (x) => {
    assert.equal(x.length, size);
    return [x.map((v, i) => (i % 1024 > cut ? v : 0)), x.map((v, i) => (i % 1024 > cut ? 0 : v))];
  });
  for (const c of [0, 1]) assert.ok(worst(out[c].subarray(SR, SR * 13), voice[c].subarray(SR, SR * 13)) < 5e-3);
});
