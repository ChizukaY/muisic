// Deux platines (deux balises <audio>) : pendant que l'une finit, l'autre démarre calée sur son rythme.
import { ANALYSIS_RATE, foldInto, makeOnsets, SHAPE, type Grid } from "./analyze.ts";
import type { MixPlan } from "./plan.ts";

type Deck = {
  el: HTMLAudioElement;
  /** Coupe le son direct quand sa boucle prend le relais */
  dry: GainNode | null;
  /** Basses */
  cut: BiquadFilterNode | null;
  /** Étouffe peu à peu les aigus */
  muffle: BiquadFilterNode | null;
  gain: GainNode | null;
  ear: Ear | null;
};

/**
 * Écoute une platine pour savoir où tombent vraiment ses temps. La position annoncée par le navigateur peut
 * être fausse de plus de 100 ms après un saut dans un MP3 : bien trop pour superposer deux rythmes.
 */
class Ear {
  private node: AnalyserNode;
  private wave: Float32Array<ArrayBuffer>;
  private skip: number;
  private onsets = makeOnsets(128);
  private grid: Grid | null = null;
  private sum = new Float32Array(SHAPE);
  private weight = new Float32Array(SHAPE);
  private looks = 0;
  /** Position annoncée moins position réelle, en secondes du son ; null tant qu'on n'a pas assez écouté */
  offset: number | null = null;

  constructor(private ctx: AudioContext, private el: HTMLAudioElement, source: AudioNode) {
    this.node = ctx.createAnalyser();
    this.node.fftSize = 32768;
    source.connect(this.node);
    this.wave = new Float32Array(this.node.fftSize);
    this.skip = Math.max(1, Math.round(ctx.sampleRate / ANALYSIS_RATE));
  }

  reset(grid: Grid | null) {
    this.grid = grid;
    this.sum.fill(0);
    this.weight.fill(0);
    this.looks = 0;
    this.offset = null;
  }

  /** `since` : depuis combien de temps (en secondes réelles) la platine joue sans interruption */
  look(since: number) {
    const g = this.grid;
    if (!g || g.shape.length !== SHAPE) return;
    const now = this.el.currentTime;
    const rate = this.el.playbackRate;
    this.node.getFloatTimeDomainData(this.wave);
    const { wave, skip } = this;
    const x = new Float32Array(Math.floor(wave.length / skip));
    for (let i = 0; i < x.length; i++) {
      for (let j = 0; j < skip; j++) x[i] += wave[i * skip + j] / skip;
    }
    const beat = 60 / g.bpm;
    let used = 0;
    for (const [i, v] of this.onsets(x)) {
      const ago = ((x.length - i) * skip) / this.ctx.sampleRate;
      if (ago > since - 0.1) continue;
      used++;
      foldInto(this.sum, this.weight, (now - ago * rate - g.beat) / beat, v);
    }
    if (used < 50 || ++this.looks < 2) return;
    this.offset = this.match(g) * beat;
  }

  /** Décalage, en temps (-0,5 à 0,5), entre le rythme entendu et celui de l'analyse */
  private match(g: Grid): number {
    const live = Array.from(this.sum, (v, i) => v / (this.weight[i] || 1));
    const ref = Array.from(g.shape, Number);
    const m = live.reduce((s, v) => s + v, 0) / SHAPE;
    const score = (d: number) => ref.reduce((s, v, i) => s + v * (live[(i + d + SHAPE) % SHAPE] - m), 0);
    let best = 0;
    for (let d = -SHAPE / 2; d < SHAPE / 2; d++) if (score(d) > score(best)) best = d;
    const [l, c, r] = [score(best - 1), score(best), score(best + 1)];
    const bend = l - 2 * c + r;
    return (best + (bend < 0 ? (0.5 * (l - r)) / bend : 0)) / SHAPE;
  }
}

/** Le son qui arrive démarre un peu avant d'être entendu, le temps de le caler */
const LEAD = 2.5;
/** Il est téléchargé à l'avance, mais pas dès le début du son en cours pour économiser les données */
const PRELOAD = 40;
/** Retour au tempo d'origine après le mélange, en secondes */
const SETTLE = 10;
const BASS_CUT = -26;
/** Le tempo du son qui finit commence à bouger à cette distance du mélange, d'autant par seconde */
const BEND_FROM = 12;
const BEND_SPEED = 0.014;
const OPEN = 20000;

type State =
  | { at: "idle" }
  | { at: "ready"; url: string; plan: MixPlan; loaded: boolean; starting: boolean }
  // Le son suivant tourne en silence ou commence à peine ; l'ancien reste le son « en cours »
  // `t0` : heure où le passage déjà fabriqué a pris le relais (mix croisé seulement)
  | { at: "locking"; url: string; plan: MixPlan; t1: number; from: number; t0?: number; started?: boolean }
  // Le nouveau son est devenu le son « en cours », l'ancien s'efface
  | { at: "mixing"; plan: MixPlan; t1: number; t0?: number }
  | { at: "settling"; from: number; t0: number };

export class Mixer {
  private decks: [Deck, Deck];
  private active = 0;
  private ctx: AudioContext | null = null;
  private state: State = { at: "idle" };
  private speed = 1;
  /** Vitesse du son en cours par rapport à la vitesse choisie, tant que son tempo est calé sur le précédent */
  private factor = 1;
  private to: AudioNode | null = null;
  private unlocked = false;
  private clock: Worker | null = null;
  /** Écart de calage, lissé, en secondes */
  private drift: number | null = null;
  private lastLook = 0;
  /** Depuis quand chaque platine joue sans saut, à l'heure du contexte audio */
  private playingSince: [number, number] = [0, 0];

  constructor(
    a: HTMLAudioElement,
    b: HTMLAudioElement,
    private on: {
      /** Le son suivant prend la main */
      swap: (url: string, el: HTMLAudioElement) => void;
      /** Un mélange commence ou finit */
      mixing: (on: boolean) => void;
      /** Le son suivant n'était pas prêt à temps */
      failed: () => void;
    },
  ) {
    this.decks = [a, b].map((el) => ({ el, dry: null, cut: null, muffle: null, gain: null, ear: null })) as [Deck, Deck];
  }

  get current() {
    return this.decks[this.active].el;
  }
  private get cur() {
    return this.decks[this.active];
  }
  private get other() {
    return this.decks[1 - this.active];
  }
  /** Vrai dès que le son suivant tourne, même en silence */
  get busy() {
    return this.state.at === "locking" || this.state.at === "mixing";
  }

  /** Branche les deux platines sur les effets. Une seule fois : une balise ne peut être branchée qu'une fois */
  connect(ctx: AudioContext, to: AudioNode) {
    this.ctx = ctx;
    this.to = to;
    for (const d of this.decks) {
      d.cut = ctx.createBiquadFilter();
      d.cut.type = "lowshelf";
      d.cut.frequency.value = 200;
      d.cut.gain.value = 0;
      d.gain = ctx.createGain();
      const src = ctx.createMediaElementSource(d.el);
      d.dry = ctx.createGain();
      d.muffle = ctx.createBiquadFilter();
      d.muffle.type = "lowpass";
      d.muffle.frequency.value = OPEN;
      src.connect(d.dry).connect(d.cut).connect(d.muffle).connect(d.gain).connect(to);
      d.ear = new Ear(ctx, d.el, src);
    }
  }

  /** Dans un geste de l'utilisateur : sans ça, l'iPhone refuse de lancer la deuxième platine toute seule */
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    if (!this.other.el.src) this.other.el.load();
  }

  setSpeed(speed: number) {
    if (speed !== this.speed && this.circle) this.cancel(); // la boucle est calée pour l'ancienne vitesse
    this.speed = speed;
    this.applySpeed();
  }
  private setRate(el: HTMLAudioElement, rate: number) {
    // À vitesse normale, caler le tempo ne doit pas changer la hauteur ; en slowed / spedup, elle suit la vitesse
    const keep = this.speed === 1;
    if (el.preservesPitch !== keep) el.preservesPitch = keep;
    if (Math.abs(el.playbackRate - rate) > 1e-5) el.playbackRate = rate;
  }
  private applySpeed() {
    this.setRate(this.cur.el, this.speed * this.factor);
    if (this.state.at === "mixing") this.setRate(this.other.el, (this.speed * this.factor) / this.state.plan.ratio);
  }

  /** Annonce le prochain enchaînement ; null s'il ne doit pas y en avoir */
  prepare(next: { url: string; plan: MixPlan } | null) {
    const s = this.state;
    if (s.at === "mixing" || s.at === "settling") {
      // Le mélange en cours se termine d'abord ; l'appelant rappelle quand tout est posé
      this.waiting = next;
      return;
    }
    if (s.at === "locking") {
      if (next?.url === s.url) return;
      this.cancel();
    }
    this.waiting = null;
    if (!next) {
      this.factor = 1;
      this.applySpeed();
      this.state = { at: "idle" };
      this.runClock(false);
      return;
    }
    const loaded = s.at === "ready" && s.loaded && s.url === next.url;
    this.state = { at: "ready", ...next, loaded, starting: false };
    this.hear(this.active, next.plan.grids?.[0] ?? null);
  }
  private waiting: { url: string; plan: MixPlan } | null = null;

  /** Arrête net tout mélange : seul reste le son en cours, à sa vitesse normale */
  cancel() {
    const s = this.state;
    if (s.at === "idle" || s.at === "ready") {
      if (s.at === "ready") {
        s.starting = false;
        this.factor = 1;
        this.applySpeed();
        this.hear(this.active, s.plan.grids?.[0] ?? null);
      }
      return;
    }
    const old = this.other;
    this.stopLoop();
    this.on.mixing(false);
    this.reset(this.cur, 0.03);
    if (s.at !== "settling") {
      if (old.gain && this.ctx) {
        const t = this.ctx.currentTime;
        old.gain.gain.cancelScheduledValues(0);
        old.gain.gain.setTargetAtTime(0, t, 0.02);
      }
      old.el.pause();
    }
    this.factor = 1;
    this.applySpeed();
    this.state = s.at === "locking" ? { at: "ready", url: s.url, plan: s.plan, loaded: true, starting: false } : { at: "idle" };
    if (s.at === "locking") this.hear(this.active, s.plan.grids?.[0] ?? null);
    this.runClock(false);
    this.takeWaiting();
  }
  /** Repart de zéro pour l'écoute d'une platine : nouveau son, ou saut dans le son */
  private hear(deck: number, grid: Grid | null) {
    this.playingSince[deck] = this.ctx?.currentTime ?? 0;
    this.decks[deck].ear?.reset(grid);
  }
  private listen(decks: number[]) {
    const now = this.ctx!.currentTime;
    if (now - this.lastLook < 0.2) return;
    this.lastLook = now;
    for (const i of decks) this.decks[i].ear?.look(now - this.playingSince[i]);
  }
  private takeWaiting() {
    const w = this.waiting;
    this.waiting = null;
    if (w) this.prepare(w);
  }

  destroy() {
    this.clock?.terminate();
    this.clock = null;
  }

  /** Retire les effets d'une platine sans toucher à son volume */
  private clearEffects(d: Deck) {
    const t = this.ctx!.currentTime;
    for (const [p, v] of [[d.cut!.gain, 0], [d.dry!.gain, 1], [d.muffle!.frequency, OPEN]] as const) {
      p.cancelScheduledValues(0);
      p.setValueAtTime(v, t);
    }
  }

  private reset(d: Deck, ramp = 0) {
    if (!d.gain || !d.cut || !d.dry || !d.muffle || !this.ctx) return;
    const t = this.ctx.currentTime;
    for (const [p, v] of [[d.gain.gain, 1], [d.cut.gain, 0], [d.dry.gain, 1], [d.muffle.frequency, OPEN]] as const) {
      p.cancelScheduledValues(0);
      if (ramp) p.setTargetAtTime(v, t, ramp);
      else p.setValueAtTime(v, t);
    }
  }

  // Une page cachée voit ses minuteries ralenties à une par seconde, pas celles d'un worker
  private runClock(on: boolean) {
    if (on === !!this.clock) return;
    if (on) {
      const src = URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 40)"], { type: "text/javascript" }));
      this.clock = new Worker(src);
      URL.revokeObjectURL(src);
      this.clock.onmessage = () => this.tick();
    } else {
      this.clock?.terminate();
      this.clock = null;
    }
  }

  /** À appeler à chaque avancée de la lecture ; près d'un mélange, l'horloge interne prend le relais */
  tick() {
    const s = this.state;
    const a = this.current;
    if (s.at === "ready") this.tickReady(s, a);
    else if (s.at === "locking") this.tickLocking(s, a);
    else if (s.at === "mixing") {
      if (s.t0 !== undefined) {
        const now = this.ctx!.currentTime;
        this.listen([this.active]);
        this.followMash(s.plan, s.t0, this.active, now < s.t1 - 0.4 ? 0.12 : 0.01);
        if (now >= s.t1 + 0.05) this.finish(s.plan);
        return;
      }
      this.listen([0, 1]);
      // Encore discret, le nouveau son peut être corrigé vite ; ensuite, seulement de façon inaudible
      const heard = 1 - ((s.t1 - this.ctx!.currentTime) * this.other.el.playbackRate) / s.plan.len;
      this.follow(s.plan, 1 - this.active, this.active, heard < 0.35 ? 0.1 : 0.03);
      if (this.ctx!.currentTime >= s.t1) this.finish(s.plan);
    } else if (s.at === "settling") {
      const x = Math.min(1, (this.ctx!.currentTime - s.t0) / SETTLE);
      // Par paliers de 0,1 % : un changement de vitesse continu ferait travailler le navigateur pour rien
      const f = s.from + (1 - s.from) * x;
      if (x === 1 || Math.abs(f - this.factor) > 0.001) {
        this.factor = x === 1 ? 1 : f;
        this.applySpeed();
      }
      if (x < 1) return;
      this.state = { at: "idle" };
      this.runClock(false);
      this.takeWaiting();
    }
  }

  private tickReady(s: Extract<State, { at: "ready" }>, a: HTMLAudioElement) {
    if (a.paused || !this.ctx || s.starting) return;
    const { plan } = s;
    const left = (plan.out - a.currentTime) / a.playbackRate;
    const b = this.other.el;
    const rate = this.speed * plan.ratio;
    const lead = Math.min(LEAD, plan.in / rate);
    if (left > PRELOAD) return;
    if (!s.loaded) {
      s.loaded = true;
      if (b.src !== s.url) b.src = s.url;
      b.preload = "auto";
      this.setRate(b, rate);
    }
    if (left > 14) return;
    this.runClock(true);
    this.bend(plan, left);
    if (plan.loop && left < 10) this.loadLoop(a.src, plan);
    this.listen([this.active]);
    if (plan.mash) return this.tickMash(s, a, b);
    const at = Math.max(0, plan.in - lead * rate);
    if (left > lead + 0.3) {
      if (b.readyState >= 1 && !b.seeking && Math.abs(b.currentTime - at) > 0.001) b.currentTime = at;
      return;
    }
    if (left > lead + 0.04) return;
    // Trop tard (saut dans le son) ou Web Audio suspendu (écran verrouillé) : le son suivant se lancera normalement
    if (left < lead - 1 || this.ctx.state !== "running" || b.readyState < 3) return this.fail();
    if (plan.loop && !this.loop?.buffer) return this.fail();
    s.starting = true;
    this.setRate(b, rate);
    this.drift = null;
    const g = this.other.gain!.gain;
    g.cancelScheduledValues(0);
    g.setValueAtTime(0, this.ctx.currentTime);
    b.play().then(
      () => {
        // Annulé entre-temps (pause, autre son choisi)
        if (this.state !== s || !s.starting) return b.pause();
        const now = this.ctx!.currentTime;
        const t0 = now + Math.max(0, (plan.out - a.currentTime) / a.playbackRate);
        const t1 = t0 + plan.len / a.playbackRate;
        this.hear(1 - this.active, plan.grids?.[1] ?? null);
        this.automate(plan, t0, t1, plan.beat / a.playbackRate);
        if (plan.loop) this.startLoop(plan.loop, a);
        this.on.mixing(true);
        this.state = { at: "locking", url: s.url, plan, t1, from: b.currentTime };
      },
      () => this.state === s && this.fail(),
    );
  }

  // Mix croisé : le passage a été fabriqué à l'avance. Il remplace le premier son au bon moment, et le second
  // tourne en silence derrière lui, calé sur l'horloge audio, pour reprendre la main à la fin.
  private tickMash(s: Extract<State, { at: "ready" }>, a: HTMLAudioElement, b: HTMLAudioElement) {
    const { plan } = s;
    const mash = plan.mash!;
    const ctx = this.ctx!;
    const at = Math.max(0, plan.in);
    const left = (plan.out - (a.currentTime - (this.cur.ear?.offset ?? 0))) / a.playbackRate;
    if (left > 0.6) {
      if (b.readyState >= 1 && !b.seeking && Math.abs(b.currentTime - at) > 0.001) b.currentTime = at;
      return;
    }
    if (left < 0.05 || ctx.state !== "running" || b.readyState < 3) return this.fail();
    const t0 = ctx.currentTime + left;
    const t1 = t0 + plan.len / (this.speed * plan.bend);
    const buffer = ctx.createBuffer(2, mash.audio[0].length, mash.rate);
    mash.audio.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    const src = ctx.createBufferSource();
    const level = ctx.createGain();
    src.buffer = buffer;
    src.playbackRate.value = this.speed;
    const ramp = (p: AudioParam, from: number, to: number, t: number, len: number) => {
      p.setValueAtTime(from, t);
      p.linearRampToValueAtTime(to, t + len);
    };
    const [g1, g2] = [this.cur.gain!.gain, this.other.gain!.gain];
    for (const p of [g1, g2]) p.cancelScheduledValues(0);
    level.gain.setValueAtTime(0, ctx.currentTime);
    g2.setValueAtTime(0, ctx.currentTime);
    ramp(level.gain, 0, 1, t0, 0.01);
    ramp(g1, 1, 0, t0, 0.01);
    ramp(level.gain, 1, 0, t1 - 0.05, 0.05);
    ramp(g2, 0, 1, t1 - 0.05, 0.05);
    this.clearEffects(this.other);
    src.connect(level).connect(this.to!);
    src.start(t0);
    this.circle = src;
    this.circleLevel = level;
    this.factor = plan.bend;
    this.drift = null;
    this.on.mixing(true);
    this.state = { at: "locking", url: s.url, plan, t1, from: at, t0, started: false };
  }

  private lockMash(s: Extract<State, { at: "locking" }>, t0: number, b: HTMLAudioElement) {
    const { plan } = s;
    const now = this.ctx!.currentTime;
    const done = (now - t0) * this.speed * plan.bend;
    if (!s.started) {
      if (done < 0 || plan.in + done * plan.ratio < s.from) return;
      s.started = true;
      this.setRate(b, this.speed * plan.bend * plan.ratio);
      this.hear(1 - this.active, plan.grids?.[1] ?? null);
      b.play().catch(() => this.state === s && this.fail());
      return;
    }
    this.listen([1 - this.active]);
    this.followMash(plan, t0, 1 - this.active, 0.12);
    if (done < plan.mash!.turn) return;
    if (b.paused || b.readyState < 3 || b.currentTime <= s.from + 0.1) {
      if (now > s.t1 - 1) this.fail();
      return;
    }
    this.active = 1 - this.active;
    this.factor = plan.bend * plan.ratio;
    this.state = { at: "mixing", plan, t1: s.t1, t0 };
    this.on.swap(s.url, b);
  }

  private followMash(plan: MixPlan, t0: number, deck: number, max: number) {
    const pace = this.speed * plan.bend * plan.ratio;
    this.steer(deck, plan.in + (this.ctx!.currentTime - t0) * pace, pace, max, 0);
  }

  private fail() {
    this.other.el.pause();
    this.stopLoop();
    this.on.mixing(false);
    this.reset(this.cur);
    this.factor = 1;
    this.applySpeed();
    this.state = { at: "idle" };
    this.runClock(false);
    this.on.failed();
  }

  private tickLocking(s: Extract<State, { at: "locking" }>, a: HTMLAudioElement) {
    const b = this.other.el;
    if (s.t0 !== undefined) return this.lockMash(s, s.t0, b);
    const since = (a.currentTime - s.plan.out) / a.playbackRate;
    // Tant qu'on n'entend presque rien, on peut corriger vite
    this.bend(s.plan, -since);
    this.listen([0, 1]);
    this.follow(s.plan, this.active, 1 - this.active, 0.12);
    if (since < 0.6 && !a.ended) return;
    if (b.paused || b.readyState < 3 || b.currentTime <= s.from + 0.1) return this.fail();
    this.active = 1 - this.active;
    this.factor *= s.plan.ratio;
    this.state = { at: "mixing", plan: s.plan, t1: s.t1 };
    this.on.swap(s.url, b);
  }

  /** Garde la platine `to` exactement en face de `from` en la freinant ou en l'accélérant à peine */
  private follow(plan: MixPlan, from: number, to: number, max: number) {
    const a = this.decks[from];
    const b = this.decks[to];
    if (plan.kind !== "beat") return;
    // Le premier son est fini (sa boucle continue seule) : on garde exactement le même tempo
    if (a.el.ended || a.el.paused) return this.setRate(b.el, a.el.playbackRate * plan.ratio);
    const posA = a.el.currentTime - (a.ear?.offset ?? 0);
    this.steer(to, plan.in + (posA - plan.out) * plan.ratio, a.el.playbackRate * plan.ratio, max, a.ear?.offset ?? 0);
  }

  /** Amène doucement une platine à la position `goal` en jouant autour de la vitesse `pace` */
  private steer(deck: number, goal: number, pace: number, max: number, guess: number) {
    const b = this.decks[deck];
    const late = b.el.currentTime - (b.ear?.offset ?? guess) - goal;
    // Les positions annoncées tremblent de quelques millisecondes : on lisse, sauf gros écart
    this.drift = this.drift === null || Math.abs(late - this.drift) > 0.03 ? late : this.drift + 0.25 * (late - this.drift);
    const fix = Math.abs(this.drift) < 0.005 ? 0 : Math.max(-max, Math.min(max, -this.drift * 1.5));
    this.setRate(b.el, pace * (1 + fix));
  }

  /** Le son qui finit glisse doucement vers le tempo de rencontre */
  private lastBend = 0;
  private bend(plan: MixPlan, left: number) {
    const now = this.ctx!.currentTime;
    const most = BEND_SPEED * Math.min(0.5, now - this.lastBend);
    this.lastBend = now;
    const goal = left < BEND_FROM ? plan.bend : 1;
    if (this.factor === goal) return;
    this.factor += Math.max(-most, Math.min(most, goal - this.factor));
    this.applySpeed();
  }

  // Boucle : quelques mesures du son qui finit, rejouées à l'échantillon près pour faire le pont
  private loop: { key: string; buffer: AudioBuffer | null } | null = null;
  private circle: AudioBufferSourceNode | null = null;
  private circleLevel: GainNode | null = null;

  private async loadLoop(url: string, plan: MixPlan) {
    const { at, len } = plan.loop!;
    const key = `${url} ${at} ${len}`;
    if (this.loop?.key === key) return;
    const loop: { key: string; buffer: AudioBuffer | null } = { key, buffer: null };
    this.loop = loop;
    try {
      const ctx = this.ctx!;
      const all = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
      const sr = all.sampleRate;
      const n = Math.round(len * sr);
      const from = Math.round((at - len) * sr);
      const buffer = ctx.createBuffer(all.numberOfChannels, n, sr);
      const seam = Math.round(0.008 * sr);
      for (let c = 0; c < all.numberOfChannels; c++) {
        const src = all.getChannelData(c);
        const dst = buffer.getChannelData(c);
        for (let i = 0; i < n; i++) dst[i] = src[from + i] ?? 0;
        // La fin se fond dans ce qui précède le début : pas de clic au bouclage
        for (let i = 0; i < seam; i++) {
          const x = i / seam;
          dst[n - seam + i] = dst[n - seam + i] * (1 - x) + (src[from - seam + i] ?? 0) * x;
        }
      }
      loop.buffer = buffer;
    } catch {
      // Sans boucle, le mélange devient un simple fondu
    }
  }

  private startLoop({ at }: { at: number }, a: HTMLAudioElement) {
    const d = this.cur;
    const ctx = this.ctx!;
    const t = ctx.currentTime + Math.max(0, (at - (a.currentTime - (d.ear?.offset ?? 0))) / a.playbackRate);
    const src = ctx.createBufferSource();
    const level = ctx.createGain();
    src.buffer = this.loop!.buffer;
    src.loop = true;
    src.playbackRate.value = a.playbackRate;
    level.gain.setValueAtTime(0, t);
    level.gain.linearRampToValueAtTime(1, t + 0.006);
    d.dry!.gain.setValueAtTime(1, t);
    d.dry!.gain.linearRampToValueAtTime(0, t + 0.006);
    src.connect(level).connect(d.cut!);
    src.start(t);
    this.circle = src;
    this.circleLevel = level;
  }

  private stopLoop(tail = 0.12) {
    const src = this.circle;
    this.circle = null;
    this.loop = null;
    const level = this.circleLevel?.gain;
    level?.cancelScheduledValues(0);
    level?.setTargetAtTime(0, this.ctx!.currentTime, 0.02);
    // Après le court fondu de sortie, pour ne pas claquer
    src?.stop(this.ctx!.currentTime + tail);
  }

  private finish(plan: MixPlan) {
    const old = this.other;
    this.stopLoop(0);
    this.on.mixing(false);
    old.el.pause();
    this.reset(old);
    // La platine libre reste muette : ce qu'elle a encore en mémoire ne doit pas s'entendre
    old.gain!.gain.setValueAtTime(0, this.ctx!.currentTime);
    this.reset(this.cur, 0.05);
    this.state = { at: "settling", from: this.factor, t0: this.ctx!.currentTime };
    this.applySpeed();
    if (this.factor === 1) this.state.t0 = -Infinity;
  }

  private automate(plan: MixPlan, t0: number, t1: number, beat: number) {
    const from = this.cur;
    const to = this.other;
    const len = t1 - t0;
    const STEPS = 32;
    const g1 = from.gain!.gain;
    const g2 = to.gain!.gain;
    const c1 = from.cut!.gain;
    const c2 = to.cut!.gain;
    for (const p of [g1, c1, c2]) p.cancelScheduledValues(0);
    g2.cancelScheduledValues(0);
    g2.setValueAtTime(0, this.ctx!.currentTime);
    g1.setValueAtTime(1, t0);
    g2.setValueAtTime(0, t0);
    for (let i = 1; i <= STEPS; i++) {
      const x = i / STEPS;
      // Un peu de marge au milieu, quand les deux sons s'additionnent, pour ne pas saturer
      const room = 1 - 0.15 * Math.sin(Math.PI * x);
      g1.linearRampToValueAtTime(i === STEPS ? 0 : Math.cos((x * Math.PI) / 2) * room, t0 + x * len);
      g2.linearRampToValueAtTime(Math.sin((x * Math.PI) / 2) * room, t0 + x * len);
    }
    // Les basses changent de main au milieu, en un temps : deux lignes de basse ensemble font un son brouillon
    const mid = t0 + len / 2;
    const swap = Math.min(beat, len / 4);
    c1.setValueAtTime(0, mid);
    c1.linearRampToValueAtTime(BASS_CUT, mid + swap);
    c2.setValueAtTime(BASS_CUT, this.ctx!.currentTime);
    c2.setValueAtTime(BASS_CUT, mid);
    c2.linearRampToValueAtTime(0, mid + swap);
    // Sons qui ne vont pas ensemble : le premier s'étouffe en s'éloignant, l'oreille lâche ses notes et son rythme
    const f = from.muffle!.frequency;
    f.cancelScheduledValues(0);
    if (plan.kind === "fade" || plan.keysMatch === false) {
      f.setValueAtTime(OPEN, t0 + len * 0.25);
      f.exponentialRampToValueAtTime(500, t1);
    }
  }
}
