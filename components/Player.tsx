"use client";

import { upload } from "@vercel/blob/client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import {
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  deleteSong,
  logout,
  moveInPlaylist,
  refreshSongs,
  saveUploads,
  recordStats,
  removeFromPlaylist,
  resetStats,
  renamePlaylist,
  setLiked,
  setSongMeta,
} from "@/app/actions";
import { useRemote, type Command, type PlayerState, type Settings } from "@/components/useRemote";
import { useMixInfos } from "@/components/useMixInfos";
import { MASH_TRIES, useMash } from "@/components/useMash";
import { Mixer } from "@/lib/mix/mixer.ts";
import { MIX_AUTO, MIX_MAX, MIX_MIN, planMix } from "@/lib/mix/plan.ts";
import type { HistoryEntry, Playlist, SongStats } from "@/lib/library";
import type { PendingStats } from "@/app/actions";
import type { ArtworkResult } from "@/app/api/artwork/route";

export type PlayerSong = {
  url: string;
  pathname: string;
  title: string;
  artist: string | null;
  cover: string | null;
  size: number;
  uploadedAt: string;
};

// Pas de "audio/*" : sur iPhone, Safari le remplace par le type vidéo et grise les MP3
// dans l'app Fichiers (https://bugs.webkit.org/show_bug.cgi?id=242110). Il faut des types précis.
const AUDIO_ACCEPT =
  ".mp3,.m4a,.aac,.wav,.flac,.aif,.aiff,audio/mpeg,audio/mp4,audio/x-m4a,audio/aac,audio/wav,audio/flac,audio/aiff,audio/ogg";

type Upload = { name: string; progress: number; error?: string };

function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "0:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

function safeName(name: string): string {
  return name.normalize("NFC").replace(/[\\/#?%]/g, "_");
}

// Dernier son écouté, pour le retrouver au même endroit à la prochaine visite
const RESUME_KEY = "muisic-resume";
// « Application ID » du portail développeur Discord (public)
const DISCORD_APP_ID = "1584921643686305916";
type Resume = { pathname: string; time: number; duration: number; queue: string[] };

type Extracted = { title?: string; artist?: string; picture?: { data: Uint8Array; format: string } };

// Lit les tags du fichier audio (titre, artiste, pochette intégrée)
async function readTags(blob: Blob): Promise<Extracted> {
  try {
    const { parseBlob } = await import("music-metadata");
    const meta = await parseBlob(blob, { skipCovers: false, duration: false });
    const pic = meta.common.picture?.[0];
    return {
      title: meta.common.title,
      artist: meta.common.artist,
      picture: pic ? { data: pic.data, format: pic.format } : undefined,
    };
  } catch {
    return {};
  }
}

async function uploadCover(base: string, data: Blob, type: string): Promise<string> {
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
  const res = await upload(`covers/${safeName(base)}.${ext}`, data, {
    access: "public",
    handleUploadUrl: "/api/upload",
    contentType: type || "image/jpeg",
  });
  return res.url;
}

// Fond flouté du plein écran : la pochette est réduite à quelques pixels dans un canvas,
// puis agrandie par le navigateur. Bien plus léger qu'un filtre blur géant (important sur PC sans GPU).
function BlurBg({ src }: { src: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const c = ref.current?.getContext("2d");
      if (!c) return;
      c.clearRect(0, 0, 12, 12);
      c.drawImage(img, 0, 0, 12, 12);
      ref.current!.classList.add("ready");
    };
    img.src = src;
  }, [src]);
  return <canvas ref={ref} className="full-bg" width={12} height={12} aria-hidden />;
}

function Cover({ song, size = 44 }: { song: PlayerSong | null; size?: number }) {
  const letter = song?.title.trim().charAt(0).toUpperCase() || "♪";
  if (song?.cover) {
    return <img className="cover" src={song.cover} alt="" loading="lazy" decoding="async" width={size} height={size} style={{ width: size, height: size }} />;
  }
  const hue = 195 + (song ? [...song.pathname].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 45, 7) : 12);
  return (
    <span
      className="cover placeholder"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `linear-gradient(135deg, hsl(${hue} 65% 52%), hsl(${hue + 15} 70% 32%))` }}
    >
      {letter}
    </span>
  );
}

const MAX_VOLUME = 3;
const NO_SONGS: PlayerSong[] = [];

// Écrêtage doux : fidèle jusqu'à 70 % du niveau maximal, puis arrondi sans jamais dépasser 100 %.
// La courbe couvre des niveaux de -CLIP_RANGE à +CLIP_RANGE, d'où la division dans le gain qui précède.
const CLIP_RANGE = 8;
function softClipCurve() {
  const curve = new Float32Array(8193);
  const knee = 0.7;
  for (let i = 0; i < curve.length; i++) {
    const x = ((2 * i) / (curve.length - 1) - 1) * CLIP_RANGE;
    const a = Math.abs(x);
    curve[i] = a <= knee ? x : Math.sign(x) * (knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee)));
  }
  return curve;
}

export default function Player({
  songs,
  playlists,
  liked,
  stats,
  history,
}: {
  songs: PlayerSong[];
  playlists: Playlist[];
  liked: string[];
  stats: Record<string, SongStats>;
  history: HistoryEntry[];
}) {
  const router = useRouter();
  // Deux balises audio pour pouvoir mélanger deux sons ; audioRef est toujours celle du son en cours
  const deckA = useRef<HTMLAudioElement>(null);
  const deckB = useRef<HTMLAudioElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const mixer = useRef<Mixer | null>(null);
  const onMix = useRef<{ swap: (url: string, el: HTMLAudioElement) => void; failed: () => void }>({ swap() {}, failed() {} });
  useEffect(() => {
    if (!deckA.current || !deckB.current) return;
    audioRef.current ??= deckA.current;
    mixer.current ??= new Mixer(deckA.current, deckB.current, {
      swap: (url, el) => onMix.current.swap(url, el),
      mixing: setMixing,
      failed: () => onMix.current.failed(),
    });
    return () => mixer.current?.destroy();
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const coverTarget = useRef<PlayerSong | null>(null);

  const [view, setView] = useState<string>("all"); // "all" ou id de playlist
  const [query, setQuery] = useState("");
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [queue, setQueue] = useState<PlayerSong[]>([]);
  // File d'attente manuelle (« Lire ensuite » / « Ajouter à la file »), prioritaire sur la liste en cours
  const [upNext, setUpNext] = useState<string[]>([]);
  const [showQueue, setShowQueue] = useState(false);
  const [pending, setPending] = useState<PendingStats>({ plays: {}, seconds: {}, history: [] });
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [menuRaw, setMenuFor] = useState<PlayerSong | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [volume, setVolume] = useState(1); // de 0 à MAX_VOLUME ; au-delà de 1, amplifié par Web Audio
  const boosted = volume > 1;
  const [muted, setMuted] = useState(false);
  const [blocked, setBlocked] = useState(false); // le navigateur attend un clic avant d'autoriser le son
  const [showDevices, setShowDevices] = useState(false);
  const [showVolume, setShowVolume] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [reverb, setReverb] = useState(false);
  const [showSpeed, setShowSpeed] = useState(false);
  const resumeAt = useRef<number | null>(null); // position à restaurer dès que le son est chargé
  const lastResumeSave = useRef(0);
  // Écoute en cours. lastT/lastAt : position du son et heure de la dernière mesure
  const listen = useRef<{ url: string | null; counted: boolean; listened: number; lastT: number; lastAt: number }>({
    url: null,
    counted: false,
    listened: 0,
    lastT: 0,
    lastAt: 0,
  });
  // À appeler chaque fois qu'un son repart du début, même si c'est le même : c'est une nouvelle écoute
  const newListen = useCallback((url: string | null) => {
    listen.current = { url, counted: false, listened: 0, lastT: 0, lastAt: Date.now() };
  }, []);
  const audioGraph = useRef<{ ctx: AudioContext; wet: GainNode; dry: GainNode; bass: BiquadFilterNode; master: GainNode; clip: WaveShaperNode } | null>(null);
  // Relance le graphe Web Audio s'il a été suspendu (page rechargée, appel, écran verrouillé) : sans lui,
  // le son avance mais reste muet. À appeler directement dans le geste de l'utilisateur, iOS l'exige.
  const wakeGraph = useCallback(() => {
    const ctx = audioGraph.current?.ctx;
    if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
  }, []);
  const [bassOn, setBassOn] = useState(false);
  const [bassDb, setBassDb] = useState(9);
  const [mix, setMix] = useState(false);
  const [mixLen, setMixLen] = useState(MIX_AUTO);
  const [cross, setCross] = useState(true); // croiser les voix et les instrus
  const [mixing, setMixing] = useState(false); // un mélange est en train de s'entendre
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [artFor, setArtFor] = useState<PlayerSong | null>(null);
  const [fullView, setFullView] = useState(false);
  const [artQuery, setArtQuery] = useState("");
  const [artResults, setArtResults] = useState<ArtworkResult[] | null>(null);

  // Sons aimés : mis à jour tout de suite à l'écran, puis enregistrés
  const [likedList, setLikedList] = useState<string[]>(liked);
  useEffect(() => setLikedList(liked), [liked]);
  const likedSet = useMemo(() => new Set(likedList), [likedList]);

  async function toggleLike(song: PlayerSong) {
    const now = !likedSet.has(song.pathname);
    setLikedList((l) => (now ? [song.pathname, ...l.filter((p) => p !== song.pathname)] : l.filter((p) => p !== song.pathname)));
    try {
      await setLiked(song.pathname, now);
      router.refresh();
    } catch {
      setLikedList(liked);
    }
  }

  const byPath = useMemo(() => new Map(songs.map((s) => [s.pathname, s])), [songs]);
  const playlist = playlists.find((p) => p.id === view) ?? null;
  const menuFor = menuRaw ? (byPath.get(menuRaw.pathname) ?? menuRaw) : null;

  useEffect(() => {
    if (view !== "all" && view !== "liked" && view !== "stats" && !playlist) setView("all");
  }, [view, playlist]);

  const viewSongs = useMemo(() => {
    const base = playlist
      ? playlist.songs.map((p) => byPath.get(p)).filter((s): s is PlayerSong => !!s)
      : view === "liked"
        ? likedList.map((p) => byPath.get(p)).filter((s): s is PlayerSong => !!s)
        : songs;
    const q = query.trim().toLowerCase();
    return q
      ? base.filter((s) => s.title.toLowerCase().includes(q) || s.artist?.toLowerCase().includes(q))
      : base;
  }, [playlist, songs, byPath, query, view, likedList]);

  const current = songs.find((s) => s.url === currentUrl) ?? null;

  // Stats : celles du serveur + celles pas encore envoyées
  const mergedStats = useMemo(() => {
    const out: Record<string, { plays: number; seconds: number }> = {};
    for (const [p, v] of Object.entries(stats)) out[p] = { plays: v.plays, seconds: v.seconds };
    for (const [p, n] of Object.entries(pending.plays)) (out[p] ??= { plays: 0, seconds: 0 }).plays += n;
    for (const [p, n] of Object.entries(pending.seconds)) (out[p] ??= { plays: 0, seconds: 0 }).seconds += n;
    return out;
  }, [stats, pending]);
  const topSongs = useMemo(
    () =>
      Object.entries(mergedStats)
        .filter(([p, v]) => v.plays > 0 && byPath.has(p))
        .sort((a, b) => b[1].plays - a[1].plays || b[1].seconds - a[1].seconds)
        .slice(0, 10)
        .map(([p, v]) => ({ song: byPath.get(p)!, ...v })),
    [mergedStats, byPath],
  );
  const recent = useMemo(() => {
    const all = [...pending.history, ...history].sort((a, b) => b.t - a.t);
    const out: { song: PlayerSong; t: number }[] = [];
    for (const h of all) {
      const song = byPath.get(h.p);
      if (!song || out[out.length - 1]?.song.pathname === h.p) continue;
      out.push({ song, t: h.t });
      if (out.length >= 20) break;
    }
    return out;
  }, [pending.history, history, byPath]);
  const totalPlays = Object.values(mergedStats).reduce((a, v) => a + v.plays, 0);
  const totalSeconds = Object.values(mergedStats).reduce((a, v) => a + v.seconds, 0);
  const formatDuration = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    return h ? `${h} h ${m.toString().padStart(2, "0")}` : `${m} min`;
  };
  const ago = (t: number) => {
    const d = (Date.now() - t) / 1000;
    if (d < 60) return "à l'instant";
    if (d < 3600) return `il y a ${Math.floor(d / 60)} min`;
    if (d < 86400) return `il y a ${Math.floor(d / 3600)} h`;
    return `il y a ${Math.floor(d / 86400)} j`;
  };

  // Ce qui sera joué ensuite : la file manuelle, puis la suite de la liste en cours
  const upcoming = useMemo(() => {
    const manual = upNext.map((p) => byPath.get(p)).filter((s): s is PlayerSong => !!s);
    const q = queue.length ? queue : viewSongs;
    const i = q.findIndex((s) => s.url === currentUrl);
    const rest = shuffle ? [] : [...q.slice(i + 1), ...q.slice(0, Math.max(i, 0))].slice(0, 15);
    return { manual, rest };
  }, [upNext, byPath, queue, viewSongs, currentUrl, shuffle]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      window.alert((e as Error).message || "Une erreur est survenue");
    } finally {
      setBusy(null);
    }
  }

  // Lancement refusé par le navigateur : signalé au téléphone qui pilote, pour qu'il dise quoi faire
  const onPlayRefused = useCallback((e: unknown) => {
    setPlaying(false);
    if ((e as Error)?.name === "NotAllowedError") setBlocked(true);
  }, []);

  const playSong = useCallback((song: PlayerSong, list?: PlayerSong[]) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (list) setQueue(list);
    resumeAt.current = null;
    mixer.current?.cancel();
    mixer.current?.unlock();
    wakeGraph();
    newListen(song.url);
    setCurrentUrl(song.url);
    audio.src = song.url;
    mixer.current?.setSpeed(Number(localStorage.getItem("muisic-speed")) || 1);
    audio.play().catch(onPlayRefused);
  }, [wakeGraph, newListen, onPlayRefused]);

  const shufflePick = useRef<{ from: string | null; url: string | null }>({ from: null, url: null });
  // Son qui suivra celui-ci, choisi à l'avance (même en aléatoire) pour pouvoir préparer le mélange
  const nextUp = useMemo<PlayerSong | null>(() => {
    for (const p of upNext) {
      const song = byPath.get(p);
      if (song) return song;
    }
    const q = queue.length ? queue : viewSongs;
    if (!q.length) return null;
    const i = q.findIndex((s) => s.url === currentUrl);
    if (shuffle && q.length > 1) {
      const others = q.filter((s) => s.url !== currentUrl);
      // Tant que le son en cours ne change pas, on garde le même tirage : il est peut-être déjà en préparation
      const last = shufflePick.current;
      const kept = last.from === currentUrl ? others.find((s) => s.url === last.url) : undefined;
      const pick = kept ?? others[Math.floor(Math.random() * others.length)];
      shufflePick.current = { from: currentUrl, url: pick.url };
      return pick;
    }
    return q[(i + 1) % q.length];
  }, [queue, viewSongs, shuffle, currentUrl, upNext, byPath]);
  // Retire de la file d'attente le son qui démarre (et ceux supprimés entre-temps qui le précédaient)
  const takeFromQueue = useCallback(
    (song: PlayerSong) => {
      const i = upNext.indexOf(song.pathname);
      if (i >= 0 && upNext.slice(0, i).every((p) => !byPath.has(p))) setUpNext(upNext.slice(i + 1));
    },
    [upNext, byPath],
  );

  const step = useCallback(
    (dir: 1 | -1) => {
      if (dir === 1) {
        if (!nextUp) return;
        takeFromQueue(nextUp);
        playSong(nextUp);
        return;
      }
      const q = queue.length ? queue : viewSongs;
      if (!q.length) return;
      if (shuffle && q.length > 1) {
        const others = q.filter((s) => s.url !== currentUrl);
        playSong(others[Math.floor(Math.random() * others.length)]);
        return;
      }
      const i = q.findIndex((s) => s.url === currentUrl);
      playSong(q[(i - 1 + q.length) % q.length]);
    },
    [queue, viewSongs, shuffle, currentUrl, playSong, nextUp, takeFromQueue],
  );

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentUrl) {
      if (viewSongs[0]) playSong(viewSongs[0], viewSongs);
      return;
    }
    if (audio.paused) {
      mixer.current?.unlock();
      wakeGraph();
      audio.play().catch(onPlayRefused);
    } else audio.pause();
  }, [currentUrl, viewSongs, playSong, wakeGraph, onPlayRefused]);

  // Mix croisé raté ou arrivé trop tard pour ce son : on revient au mix normal
  const [mashOff, setMashOff] = useState<string | null>(null);
  const seekTo = useCallback((t: number) => {
    // Son restauré mais pas encore chargé : on change la position à restaurer
    if (resumeAt.current != null) resumeAt.current = t;
    else if (audioRef.current) {
      mixer.current?.cancel();
      audioRef.current.currentTime = t;
      setMashOff(null); // le passage croisé est peut-être de nouveau devant nous
    }
  }, []);

  // Reprise : la position est notée pendant l'écoute, puis restaurée (en pause) à l'ouverture
  const saveResume = useCallback(() => {
    const audio = audioRef.current;
    // Tant que la position restaurée n'est pas appliquée, currentTime vaut 0 : ne pas l'écraser
    if (!audio || !current || resumeAt.current != null) return;
    const data: Resume = {
      pathname: current.pathname,
      time: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
      queue: queue.map((s) => s.pathname),
    };
    lastResumeSave.current = Date.now();
    try {
      localStorage.setItem(RESUME_KEY, JSON.stringify(data));
    } catch {}
  }, [current, queue]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || audio.src) return;
    try {
      const saved = JSON.parse(localStorage.getItem(RESUME_KEY) ?? "null") as Resume | null;
      const song = saved && byPath.get(saved.pathname);
      if (!song) return;
      const t = saved.time > 0 ? saved.time : 0;
      resumeAt.current = t;
      setQueue((saved.queue ?? []).map((p) => byPath.get(p)).filter((s): s is PlayerSong => !!s));
      setCurrentUrl(song.url);
      setTime(t);
      setDuration(saved.duration || 0);
      audio.src = song.url;
    } catch {}
    // Une seule fois, à l'ouverture
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveResume();
      else if (audioRef.current && !audioRef.current.paused) wakeGraph();
    };
    window.addEventListener("pagehide", saveResume);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", saveResume);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [saveResume, wakeGraph]);

  // File d'attente gardée entre les visites
  useEffect(() => {
    try {
      setUpNext(JSON.parse(localStorage.getItem("muisic-upnext") ?? "[]"));
      const p = JSON.parse(localStorage.getItem("muisic-pending-stats") ?? "null");
      if (p) {
        pendingRef.current = p;
        setPending(p);
      }
    } catch {}
  }, []);
  useEffect(() => {
    localStorage.setItem("muisic-upnext", JSON.stringify(upNext));
  }, [upNext]);

  // Stats d'écoute : comptées sur l'appareil puis envoyées par paquets
  // pendingRef fait foi : l'état React ne sert qu'à l'affichage et a jusqu'à 10 s de retard
  const pendingRef = useRef(pending);
  const lastPendingSave = useRef(0);
  const flushing = useRef(false);

  const savePending = useCallback((p: PendingStats) => {
    pendingRef.current = p;
    lastPendingSave.current = Date.now();
    setPending(p);
    localStorage.setItem("muisic-pending-stats", JSON.stringify(p));
  }, []);

  const flushStats = useCallback(
    async (force = false) => {
      const p = pendingRef.current;
      const count = Object.keys(p.plays).length + Object.keys(p.seconds).length;
      if (!count || flushing.current) return;
      const last = Number(localStorage.getItem("muisic-stats-flushed") ?? 0);
      const totalPlays = Object.values(p.plays).reduce((a, b) => a + b, 0);
      if (!force && totalPlays < 5 && Date.now() - last < 30 * 60 * 1000) return;
      flushing.current = true;
      try {
        await recordStats(p);
        localStorage.setItem("muisic-stats-flushed", String(Date.now()));
        // Garde ce qui a été écouté pendant l'envoi
        const now = pendingRef.current;
        const minus = (a: Record<string, number>, b: Record<string, number>) =>
          Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v - (b[k] ?? 0)]).filter(([, v]) => (v as number) > 0));
        savePending({
          plays: minus(now.plays, p.plays),
          seconds: minus(now.seconds, p.seconds),
          history: now.history.filter((h) => !p.history.some((s) => s.p === h.p && s.t === h.t)),
        });
        router.refresh();
      } catch {
        // on réessaiera plus tard
      } finally {
        flushing.current = false;
      }
    },
    [router, savePending],
  );

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState !== "hidden") return;
      const last = Number(localStorage.getItem("muisic-stats-flushed") ?? 0);
      if (Date.now() - last > 10 * 60 * 1000) flushStats(true);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [flushStats]);

  function trackTime(t: number, dur: number) {
    const l = listen.current;
    const song = songs.find((s) => s.url === currentUrl);
    if (!song) return;
    if (l.url !== song.url) {
      // Nouveau son : on enregistre le temps écouté du précédent
      listen.current = { url: song.url, counted: false, listened: 0, lastT: t, lastAt: Date.now() };
      return;
    }
    const delta = t - l.lastT;
    const elapsed = (Date.now() - l.lastAt) / 1000;
    l.lastT = t;
    l.lastAt = Date.now();
    // Un saut dans le son n'est pas de l'écoute. Écran verrouillé, les mesures peuvent s'espacer :
    // on compare donc au temps réellement passé.
    const rate = audioRef.current?.playbackRate || 1;
    if (delta <= 0 || delta > Math.max(2, elapsed * rate + 1)) return;
    l.listened += delta;
    const p = pendingRef.current;
    const sec = { ...p.seconds, [song.pathname]: (p.seconds[song.pathname] ?? 0) + delta };
    // Une écoute compte après 30 secondes (ou la moitié d'un son court)
    if (!l.counted && l.listened >= Math.min(30, (dur || 60) / 2)) {
      l.counted = true;
      const next = {
        plays: { ...p.plays, [song.pathname]: (p.plays[song.pathname] ?? 0) + 1 },
        seconds: sec,
        history: [{ p: song.pathname, t: Date.now() }, ...p.history].slice(0, 100),
      };
      savePending(next);
      flushStats();
    } else {
      // Sauvegarde légère du temps d'écoute toutes les ~10 s
      const next = { ...p, seconds: sec };
      pendingRef.current = next;
      if (Date.now() - lastPendingSave.current > 10_000) savePending(next);
    }
  }
  const trackTimeRef = useRef(trackTime);
  trackTimeRef.current = trackTime;

  // Vue plein écran : Échap pour fermer, espace pour lecture/pause
  const [deviceFs, setDeviceFs] = useState(false);
  const sheetOpenRef = useRef(false);
  sheetOpenRef.current = showSpeed || showQueue || showDevices;
  const togglePlayRef = useRef(togglePlay); // pilote l'autre appareil quand la télécommande est active
  useEffect(() => {
    if (!fullView) return;
    const isSpace = (e: KeyboardEvent) =>
      e.key === " " && !(e.target instanceof HTMLInputElement && e.target.type !== "range") && !(e.target instanceof HTMLTextAreaElement);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (sheetOpenRef.current) {
          setShowSpeed(false);
          setShowQueue(false);
          setShowDevices(false);
        } else if (!document.fullscreenElement) {
          setFullView(false);
        }
      }
      if (isSpace(e)) {
        // empêche aussi le bouton qui a le focus de se déclencher (sinon lecture puis pause aussitôt)
        e.preventDefault();
        if (e.repeat) return;
        togglePlayRef.current();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (isSpace(e)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [fullView]);

  // L'état « plein écran de l'appareil » suit le navigateur (Échap, F11...)
  useEffect(() => {
    const sync = () => {
      if (tauriWin() && document.documentElement.classList.contains("mw-fs") && !document.fullscreenElement) return;
      document.documentElement.classList.toggle("mw-fs", !!document.fullscreenElement);
      setDeviceFs(!!document.fullscreenElement);
    };
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  // En quittant la vue plein écran, on quitte aussi le plein écran de l'appareil
  useEffect(() => {
    if (!fullView && deviceFs) setDeviceFullscreen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullView]);

  function tauriWin(): { setFullscreen(v: boolean): Promise<void> } | null {
    const t = (window as unknown as { __TAURI__?: { window?: { getCurrentWindow(): { setFullscreen(v: boolean): Promise<void> } } } }).__TAURI__;
    return t?.window?.getCurrentWindow() ?? null;
  }

  async function setDeviceFullscreen(on: boolean) {
    const root = document.documentElement;
    const w = tauriWin();
    if (w) {
      // App Windows : c'est la fenêtre entière qui passe en plein écran, et on cache la barre de titre
      try {
        await w.setFullscreen(on);
        root.classList.toggle("mw-fs", on);
        setDeviceFs(on);
        return;
      } catch {
        // ancienne version de l'app sans cette permission : on tente le plein écran du navigateur
      }
    }
    try {
      if (on) await root.requestFullscreen?.();
      else if (document.fullscreenElement) await document.exitFullscreen();
    } catch {}
    root.classList.toggle("mw-fs", on && !!document.fullscreenElement);
    setDeviceFs(!!document.fullscreenElement);
  }

  function toggleBrowserFullscreen() {
    setDeviceFullscreen(!deviceFs);
  }

  // Volume mémorisé entre les visites
  useEffect(() => {
    const v = Number(localStorage.getItem("muisic-volume"));
    if (Number.isFinite(v) && v >= 0 && v <= MAX_VOLUME && localStorage.getItem("muisic-volume") !== null) setVolume(v);
    setMuted(localStorage.getItem("muisic-muted") === "1");
  }, []);

  useEffect(() => {
    for (const audio of [deckA.current, deckB.current]) {
      if (!audio) continue;
      audio.volume = Math.min(1, volume);
      audio.muted = muted;
    }
    localStorage.setItem("muisic-volume", String(volume));
    localStorage.setItem("muisic-muted", muted ? "1" : "0");
  }, [volume, muted]);

  // Vitesse : la tonalité suit la vitesse, comme un vrai slowed / spedup
  useEffect(() => {
    const v = Number(localStorage.getItem("muisic-speed"));
    if (v >= 0.5 && v <= 1.5) setSpeed(v);
    setReverb(localStorage.getItem("muisic-reverb") === "1");
  }, []);

  useEffect(() => {
    mixer.current?.setSpeed(speed);
    localStorage.setItem("muisic-speed", String(speed));
  }, [speed, currentUrl]);

  // Effets DJ (réverbe, bass boost, volume au-delà de 100 %, mix auto) : le graphe Web Audio n'est créé qu'au premier effet activé
  useEffect(() => {
    setBassOn(localStorage.getItem("muisic-bass") === "1");
    const d = Number(localStorage.getItem("muisic-bass-db"));
    if (d >= 3 && d <= 18) setBassDb(d);
    setMix(localStorage.getItem("muisic-automix") === "1");
    setCross(localStorage.getItem("muisic-automix-cross") !== "0");
    const l = Number(localStorage.getItem("muisic-automix-dur"));
    if (l >= MIX_MIN && l <= MIX_MAX) setMixLen(l);
  }, []);

  useEffect(() => {
    localStorage.setItem("muisic-reverb", reverb ? "1" : "0");
    localStorage.setItem("muisic-bass", bassOn ? "1" : "0");
    localStorage.setItem("muisic-bass-db", String(bassDb));
    localStorage.setItem("muisic-automix", mix ? "1" : "0");
    localStorage.setItem("muisic-automix-cross", cross ? "1" : "0");
    localStorage.setItem("muisic-automix-dur", String(mixLen));
    if (!mixer.current) return;
    if ((reverb || bassOn || boosted || mix) && !audioGraph.current) {
      // iOS coupe Web Audio en arrière-plan, sauf si la page se déclare comme lecteur (Safari 17.5+)
      const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
      if (session) session.type = "playback";
      const ctx = new AudioContext();
      const len = Math.floor(ctx.sampleRate * 2.8);
      const ir = ctx.createBuffer(2, len, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const d = ir.getChannelData(c);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
      }
      const bass = ctx.createBiquadFilter();
      bass.type = "lowshelf";
      bass.frequency.value = 110;
      const master = ctx.createGain();
      const conv = ctx.createConvolver();
      conv.buffer = ir;
      const wet = ctx.createGain();
      const dry = ctx.createGain();
      mixer.current.connect(ctx, bass);
      bass.connect(dry).connect(master);
      bass.connect(conv).connect(wet).connect(master);
      const clip = ctx.createWaveShaper();
      clip.oversample = "2x";
      master.connect(clip).connect(ctx.destination);
      audioGraph.current = { ctx, wet, dry, bass, master, clip };
    }
    const g = audioGraph.current;
    if (g) {
      g.wet.gain.value = reverb ? 0.45 : 0;
      // Marge pour les effets ; sans eux, 100 % reste exactement le niveau d'origine
      g.dry.gain.value = reverb || bassOn ? 0.85 : 1;
      g.bass.gain.value = bassOn ? bassDb : 0;
      // On baisse un peu le volume général pour éviter la saturation quand les basses sont poussées
      const level = bassOn ? Math.pow(10, -bassDb / 40) : 1;
      // Au-delà de 100 %, les pics sont arrondis au lieu d'être coupés net, ce qui grésillerait
      g.master.gain.value = boosted ? (level * volume) / CLIP_RANGE : level;
      if (boosted !== (g.clip.curve !== null)) g.clip.curve = boosted ? softClipCurve() : null;
      wakeGraph();
    }
  }, [reverb, bassOn, bassDb, volume, boosted, mix, mixLen, cross, wakeGraph]);

  // Boucle A-B : vérifiée souvent pendant la lecture pour un retour précis au point A
  useEffect(() => {
    setLoopA(null);
    setLoopB(null);
  }, [currentUrl]);

  useEffect(() => {
    if (loopA == null || loopB == null) return;
    const id = setInterval(() => {
      const a = audioRef.current;
      if (!a || a.paused || (a.currentTime < loopB && a.currentTime >= loopA - 0.25)) return;
      trackTimeRef.current(a.currentTime, a.duration);
      a.currentTime = loopA;
      const l = listen.current;
      l.lastT = loopA;
      // Passage en boucle : une écoute de plus à chaque durée complète du son
      if (l.listened >= a.duration) {
        l.counted = false;
        l.listened = 0;
      }
    }, 25);
    return () => clearInterval(id);
  }, [loopA, loopB]);

  function curTime() {
    return audioRef.current?.currentTime ?? 0;
  }
  function setLoopStart() {
    const t = curTime();
    setLoopA(t);
    if (loopB != null && loopB <= t + 0.2) setLoopB(null);
  }
  function setLoopEnd() {
    const t = Math.min(curTime(), (duration || Infinity) - 0.05);
    const a = loopA ?? 0;
    if (t <= a + 0.2) return;
    setLoopA(a);
    setLoopB(t);
    if (audioRef.current) audioRef.current.currentTime = a;
  }
  function quickLoop(sec: number) {
    const a = curTime();
    const b = Math.min(a + sec, (duration || Infinity) - 0.05);
    if (b <= a + 0.2) return;
    setLoopA(a);
    setLoopB(b);
  }
  function clearLoop() {
    setLoopA(null);
    setLoopB(null);
  }

  // Mix auto : la fin du son en cours se fond dans le début du suivant (voir lib/mix)
  // Le reste de la bibliothèque n'est analysé d'avance que sur PC, pour ne pas vider le forfait du téléphone
  const [onPhone, setOnPhone] = useState(true);
  useEffect(() => setOnPhone(window.matchMedia("(pointer: coarse)").matches), []);
  const { infos: mixInfos, working: analyzing } = useMixInfos(mix, [current, nextUp], onPhone ? NO_SONGS : songs);
  // Calage raté sur ce son : 1 = simple fondu, 2 = pas de mélange
  const [mixFails, setMixFails] = useState<{ url: string | null; n: number }>({ url: null, n: 0 });
  const fails = mixFails.url === currentUrl ? mixFails.n : 0;
  const infoOut = current ? mixInfos[current.pathname] : undefined;
  const infoIn = nextUp ? mixInfos[nextUp.pathname] : undefined;
  const mashWanted = mix && cross && !repeat && loopB == null && mashOff !== currentUrl;
  const mash = useMash(mashWanted, current, nextUp, infoOut, infoIn, mixLen, onPhone);
  const plainPlan = useMemo(() => {
    if (!mix || repeat || loopB != null || fails > 1 || !current || !nextUp || nextUp.url === currentUrl || !(duration > 0)) return null;
    return planMix(infoOut ?? null, infoIn ?? null, duration, mixLen, speed, { simple: fails > 0, loops: !onPhone });
  }, [onPhone, mix, repeat, loopB, fails, current, nextUp, currentUrl, duration, infoOut, infoIn, mixLen, speed]);
  const mixPlan = plainPlan && mashWanted && fails === 0 && mash.plan ? mash.plan : plainPlan;
  const mashReady = mixPlan === mash.plan ? mash.plan : null;
  useEffect(() => {
    // Prêt alors que le passage est déjà dépassé, ou presque
    const a = audioRef.current;
    if (mashReady && a && !mixer.current?.busy && a.currentTime > mashReady.out - 3 * a.playbackRate) setMashOff(currentUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mashReady]);
  const mashLate = mix && cross && !!currentUrl && mashOff === currentUrl;
  // Nouveau son : on retente, même si ça avait raté la dernière fois
  useEffect(() => setMashOff(null), [currentUrl]);
  const nextUrl = nextUp?.url;
  useEffect(() => {
    mixer.current?.prepare(mixPlan && nextUrl ? { url: nextUrl, plan: mixPlan } : null);
  }, [mixPlan, nextUrl]);

  onMix.current = {
    swap(url, el) {
      const song = songs.find((s) => s.url === url);
      audioRef.current = el;
      newListen(url);
      listen.current.lastT = el.currentTime;
      if (song) takeFromQueue(song);
      setCurrentUrl(url);
      setDuration(el.duration);
      setTime(el.currentTime);
    },
    failed() {
      if (mixPlan?.mash) setMashOff(currentUrl);
      else setMixFails({ url: currentUrl, n: fails + 1 });
      if (audioRef.current?.ended) step(1);
    },
  };

  // Télécommande : cet appareil peut être piloté par un autre, ou en piloter un
  const pendingSong = useRef<{ pathname: string; list?: string[] } | null>(null);
  const playPath = useCallback(
    (pathname: string, list?: string[]) => {
      const song = byPath.get(pathname);
      if (!song) return false;
      playSong(song, list?.map((x) => byPath.get(x)).filter((x): x is PlayerSong => !!x));
      return true;
    },
    [byPath, playSong],
  );
  // Son ajouté depuis l'autre appareil : il est lu dès que la bibliothèque est à jour ici
  useEffect(() => {
    const p = pendingSong.current;
    if (p && playPath(p.pathname, p.list)) pendingSong.current = null;
  }, [playPath]);

  function applySettings(v: Partial<Settings>) {
    if (v.shuffle !== undefined) setShuffle(v.shuffle);
    if (v.repeat !== undefined) setRepeat(v.repeat);
    if (v.volume !== undefined) setVolume(Math.min(MAX_VOLUME, Math.max(0, v.volume)));
    if (v.muted !== undefined) setMuted(v.muted);
    if (v.speed !== undefined) setSpeed(Math.min(1.5, Math.max(0.5, v.speed)));
    if (v.reverb !== undefined) setReverb(v.reverb);
    if (v.bassOn !== undefined) setBassOn(v.bassOn);
    if (v.bassDb !== undefined) setBassDb(Math.min(18, Math.max(3, v.bassDb)));
    if (v.mix !== undefined) setMix(v.mix);
    if (v.mixLen !== undefined) setMixLen(v.mixLen === MIX_AUTO ? MIX_AUTO : Math.min(MIX_MAX, Math.max(MIX_MIN, v.mixLen)));
    if (v.upNext !== undefined) setUpNext(v.upNext);
  }

  function execute(c: Command) {
    const paused = audioRef.current?.paused ?? true;
    if (c.do !== "set") pendingSong.current = null;
    if (c.do === "song") {
      if (playPath(c.pathname, c.list)) return;
      pendingSong.current = c;
      router.refresh();
    } else if (c.do === "play") {
      if (paused) togglePlay();
    } else if (c.do === "pause") {
      if (!paused) togglePlay();
    } else if (c.do === "step") step(c.dir);
    else if (c.do === "seek") {
      seekTo(c.t);
      setTime(c.t);
    } else if (c.do === "loopStart") setLoopStart();
    else if (c.do === "loopEnd") setLoopEnd();
    else if (c.do === "loopClear") clearLoop();
    else if (c.do === "loopQuick") quickLoop(c.sec);
    else if (c.do === "set") applySettings(c.settings);
  }

  const local: PlayerState = {
    song: current && { pathname: current.pathname, title: current.title, artist: current.artist },
    playing,
    time,
    duration,
    shuffle,
    repeat,
    volume,
    muted,
    speed,
    reverb,
    bassOn,
    bassDb,
    mix,
    mixLen,
    loopA,
    loopB,
    upNext,
    rest: upcoming.rest.map((x) => x.pathname),
    blocked,
  };
  const remote = useRemote(
    () => ({ ...local, time: resumeAt.current ?? audioRef.current?.currentTime ?? 0 }),
    execute,
    (name) => flash(`${name} ne répond plus`),
  );
  const { changed } = remote;
  // Prévient l'appareil qui nous pilote ; la position n'est envoyée qu'aux sauts, il la fait avancer lui-même
  const stateKey = JSON.stringify({ ...local, time: 0 });
  useEffect(changed, [stateKey, changed]);

  const target = remote.target;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!target?.state.playing) return;
    const id = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [target?.state.playing]);
  // Son lancé sur l'autre appareil mais pas encore connu ici : on recharge la bibliothèque
  const targetSong = target?.state.song ?? null;
  const missing = targetSong && !byPath.has(targetSong.pathname) ? targetSong.pathname : null;
  useEffect(() => {
    if (missing) router.refresh();
  }, [missing, router]);

  // Ce que montre et pilote le lecteur à l'écran : l'appareil choisi, ou celui-ci
  const shown = target ? target.state : local;
  const songFrom = (x: NonNullable<PlayerState["song"]>): PlayerSong =>
    byPath.get(x.pathname) ?? { ...x, url: "", cover: null, size: 0, uploadedAt: "" };
  const pathsToSongs = (paths: string[]) => paths.map((x) => byPath.get(x)).filter((x): x is PlayerSong => !!x);
  const shownTime = target?.state.playing
    ? Math.min(target.state.duration || Infinity, target.state.time + ((Date.now() - target.at) / 1000) * target.state.speed)
    : shown.time;
  const send = remote.command;
  const ui = {
    ...shown,
    time: shownTime,
    song: target ? targetSong && songFrom(targetSong) : current,
    manual: pathsToSongs(shown.upNext),
    rest: target ? pathsToSongs(shown.rest) : upcoming.rest,
    set(v: Partial<Settings>) {
      if (target) send({ do: "set", settings: v }, v);
      else applySettings(v);
    },
    playSong(song: PlayerSong, list?: PlayerSong[]) {
      if (!target) return playSong(song, list);
      // Très longue liste : on n'envoie que la partie autour du son choisi
      const from = list ? Math.max(0, list.indexOf(song) - 100) : 0;
      send(
        { do: "song", pathname: song.pathname, list: list?.slice(from, from + 600).map((x) => x.pathname) },
        { song: { pathname: song.pathname, title: song.title, artist: song.artist }, playing: true, time: 0, duration: 0 },
      );
    },
    step(dir: 1 | -1) {
      if (target) send({ do: "step", dir });
      else step(dir);
    },
    togglePlay() {
      if (!target) togglePlay();
      else if (!target.state.song && viewSongs[0]) ui.playSong(viewSongs[0], viewSongs);
      else if (target.state.playing) send({ do: "pause" }, { playing: false });
      else send({ do: "play" }, { playing: true });
    },
    seek(t: number) {
      if (target) return send({ do: "seek", t }, { time: t });
      seekTo(t);
      setTime(t);
    },
    loopStart: () => (target ? send({ do: "loopStart" }) : setLoopStart()),
    loopEnd: () => (target ? send({ do: "loopEnd" }) : setLoopEnd()),
    loopClear: () => (target ? send({ do: "loopClear" }) : clearLoop()),
    loopQuick: (sec: number) => (target ? send({ do: "loopQuick", sec }) : quickLoop(sec)),
  };
  togglePlayRef.current = ui.togglePlay;

  function chooseDevice(id: string | null) {
    // Le son ne doit pas sortir des deux appareils à la fois
    if (id) audioRef.current?.pause();
    remote.select(id);
    setShowDevices(false);
  }
  function openDevices() {
    remote.discover();
    setShowDevices(true);
  }
  // Un autre appareil joue pendant que celui-ci est silencieux : on propose de le piloter
  const suggested = target || playing ? null : (remote.devices.find((d) => d.state.playing && d.state.song) ?? null);

  const looping = ui.loopA != null && ui.loopB != null;
  const djActive = ui.speed !== 1 || ui.reverb || ui.bassOn || looping || ui.volume > 1 || ui.mix;

  function toggleMix() {
    // Dans le geste : l'iPhone n'autorise la deuxième platine qu'à ce moment-là
    if (!target) mixer.current?.unlock();
    ui.set({ mix: !ui.mix });
  }
  // Ce qui va se passer à la fin du son, en clair
  const mixHint = (() => {
    if (!ui.mix) return "La fin d'un son se fond dans le début du suivant, avec les rythmes calés, comme un DJ.";
    if (target) return "Les sons s'enchaînent sur l'autre appareil.";
    if (!current || !nextUp) return "Lance un son pour préparer le prochain mix.";
    if (repeat) return "En pause tant que la répétition du son est activée.";
    if (loopB != null) return "En pause tant qu'une boucle est active.";
    if (analyzing === current.pathname || analyzing === nextUp.pathname) return "Analyse des deux sons…";
    if (!mixPlan) return "Pas de mix possible entre ces deux sons.";
    const title = `Ensuite : ${nextUp.title}`;
    if (mixPlan.mash) return `${title} · voix et instrus croisées pendant ${Math.round(mixPlan.len / speed / mixPlan.bend)} s`;
    if (mixPlan.kind === "fade") return `${title} · simple fondu de ${Math.round(mixPlan.len / speed)} s`;
    const tempo = `${Math.round((infoOut?.tail?.bpm ?? 0) * speed * mixPlan.bend)} BPM`;
    const key = mixPlan.keysMatch === null ? "" : mixPlan.keysMatch ? " · tonalités qui vont ensemble" : " · tonalités différentes, mix raccourci";
    const loop = mixPlan.loop ? ", avec un passage en boucle pour faire le pont" : "";
    return `${title} · rythmes calés à ${tempo} pendant ${Math.round(mixPlan.len / speed)} s${loop}${key}`;
  })();

  const speedPresets: [string, number][] = [
    ["Slowed", 0.85],
    ["Normal", 1],
    ["Spedup", 1.15],
  ];
  const speedLabel = ui.speed === 1 ? "1×" : `${ui.speed.toFixed(2).replace(/0$/, "")}×`;

  function changeVolume(v: number) {
    ui.set({ volume: Math.min(MAX_VOLUME, Math.max(0, Math.round(v * 100) / 100)), muted: false });
  }
  const shownVolume = ui.muted ? 0 : ui.volume;
  const volumeIcon = ui.muted || ui.volume === 0 ? "🔇" : ui.volume < 0.5 ? "🔉" : "🔊";

  // Contrôles sur l'écran de verrouillage du téléphone
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.metadata = current
      ? new MediaMetadata({
          title: current.title,
          artist: current.artist ?? "Mewzic",
          album: playlist?.name ?? "Mewzic",
          artwork: current.cover
            ? [{ src: current.cover, sizes: "512x512" }]
            : [{ src: "/logo-512.png?v=2", sizes: "512x512", type: "image/png" }],
        })
      : null;
    ms.setActionHandler("play", () => {
      wakeGraph();
      audioRef.current?.play().catch(() => {});
    });
    ms.setActionHandler("pause", () => audioRef.current?.pause());
    ms.setActionHandler("previoustrack", () => step(-1));
    ms.setActionHandler("nexttrack", () => step(1));
    ms.setActionHandler("seekto", (d) => {
      if (d.seekTime != null) seekTo(d.seekTime);
    });
  }, [current, step, playlist, wakeGraph, seekTo]);

  // App Windows : affiche le son en cours sur le profil Discord
  const discordTitle = current?.title;
  const discordArtist = current?.artist;
  const discordCover = current?.cover;
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !DISCORD_APP_ID) return;
    const invoke = (window as unknown as { __TAURI__?: { core?: { invoke(cmd: string, args: unknown): Promise<unknown> } } })
      .__TAURI__?.core?.invoke;
    if (!invoke) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = () => {
      let track = null;
      if (discordTitle && !audio.paused) {
        // Slowed / spedup : la barre de Discord avance en temps réel, on convertit donc la position
        const start = Math.round(Date.now() - (audio.currentTime / audio.playbackRate) * 1000);
        // Discord refuse tout le statut si l'adresse de l'image dépasse 256 caractères (titres longs ou accentués)
        const logo = `${window.location.origin}/logo-512.png?v=2`;
        const cover = discordCover ? new URL(discordCover, window.location.origin).href : logo;
        track = {
          appId: DISCORD_APP_ID,
          title: discordTitle,
          artist: discordArtist ?? null,
          image: cover.length <= 256 ? cover : logo,
          start,
          end: Number.isFinite(audio.duration) ? Math.round(start + (audio.duration / audio.playbackRate) * 1000) : null,
        };
      }
      // Les versions de l'app sans cette commande refusent l'appel : rien à faire
      invoke("discord_presence", { track }).catch(() => {});
    };
    // Changer de son déclenche plusieurs événements d'affilée : on n'envoie que le dernier état
    const update = () => {
      clearTimeout(timer);
      timer = setTimeout(send, 400);
    };
    const events = ["playing", "pause", "seeked", "ratechange", "durationchange"];
    events.forEach((e) => audio.addEventListener(e, update));
    update();
    return () => {
      clearTimeout(timer);
      events.forEach((e) => audio.removeEventListener(e, update));
    };
    // currentUrl : après un mix, le son suivant est sur l'autre balise audio
  }, [discordTitle, discordArtist, discordCover, currentUrl]);

  async function onFiles(files: FileList | null) {
    if (!files?.length) return;
    const list = Array.from(files);
    const targetPlaylist = playlist?.id ?? null;
    setUploads(list.map((f) => ({ name: f.name, progress: 0 })));
    const done: { pathname: string; meta: { title?: string; artist?: string; cover?: string } }[] = [];
    await Promise.all(
      list.map(async (file, idx) => {
        try {
          const tags = await readTags(file);
          const res = await upload(`songs/${safeName(file.name)}`, file, {
            access: "public",
            handleUploadUrl: "/api/upload",
            contentType: file.type || "audio/mpeg",
            multipart: file.size > 50 * 1024 * 1024,
            onUploadProgress: ({ percentage }) =>
              setUploads((u) => u.map((x, i) => (i === idx ? { ...x, progress: Math.min(percentage, 95) } : x))),
          });
          let cover: string | undefined;
          if (tags.picture) {
            const base = file.name.replace(/\.[^.]+$/, "");
            const pic = new Blob([tags.picture.data as BlobPart], { type: tags.picture.format });
            cover = await uploadCover(base, pic, tags.picture.format).catch(() => undefined);
          }
          done.push({ pathname: res.pathname, meta: { title: tags.title, artist: tags.artist, cover } });
          setUploads((u) => u.map((x, i) => (i === idx ? { ...x, progress: 100 } : x)));
        } catch (e) {
          setUploads((u) =>
            u.map((x, i) => (i === idx ? { ...x, error: (e as Error).message || "Échec" } : x)),
          );
        }
      }),
    );
    if (done.length) await saveUploads(done, targetPlaylist).catch(() => {});
    if (fileRef.current) fileRef.current.value = "";
    await refreshSongs();
    router.refresh();
    setTimeout(() => setUploads((u) => u.filter((x) => x.error)), 2500);
  }

  async function onCoverFile(files: FileList | null) {
    const song = coverTarget.current;
    const file = files?.[0];
    if (coverRef.current) coverRef.current.value = "";
    if (!song || !file) return;
    await run("Envoi de la pochette…", async () => {
      const url = await uploadCover(song.title, file, file.type);
      await setSongMeta(song.pathname, { cover: url });
    });
  }

  async function extractCover(song: PlayerSong) {
    await run("Recherche de la pochette…", async () => {
      const blob = await fetch(song.url).then((r) => r.blob());
      const tags = await readTags(blob);
      if (!tags.picture) throw new Error("Aucune pochette trouvée dans ce fichier");
      const pic = new Blob([tags.picture.data as BlobPart], { type: tags.picture.format });
      const url = await uploadCover(song.title, pic, tags.picture.format);
      await setSongMeta(song.pathname, {
        cover: url,
        title: song.title === tags.title ? undefined : tags.title,
        artist: song.artist ? undefined : tags.artist,
      });
    });
  }

  function playNext(song: PlayerSong) {
    ui.set({ upNext: [song.pathname, ...ui.upNext.filter((p) => p !== song.pathname)] });
    setMenuFor(null);
    flash(`« ${song.title} » sera lu ensuite`);
  }

  function addToQueue(song: PlayerSong) {
    ui.set({ upNext: [...ui.upNext.filter((p) => p !== song.pathname), song.pathname] });
    setMenuFor(null);
    flash(`« ${song.title} » ajouté à la file`);
  }

  function flash(msg: string) {
    setBusy(msg);
    setTimeout(() => setBusy((b) => (b === msg ? null : b)), 2000);
  }

  // Import depuis un lien direct vers un fichier audio
  async function importFromLink() {
    const url = window.prompt("Colle le lien du fichier audio (Google Drive, Dropbox, lien .mp3…)");
    if (!url?.trim()) return;
    const targetPlaylist = playlist?.id ?? null;
    await run("Import du son…", async () => {
      const res = await fetch("/api/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = (await res.json()) as { pathname?: string; url?: string; error?: string };
      if (!data.pathname || !data.url) throw new Error(data.error || "Import impossible");
      setBusy("Lecture des infos du son…");
      const meta: { title?: string; artist?: string; cover?: string } = {};
      try {
        const blob = await fetch(data.url).then((r) => r.blob());
        const tags = await readTags(blob);
        meta.title = tags.title;
        meta.artist = tags.artist;
        if (tags.picture) {
          const pic = new Blob([tags.picture.data as BlobPart], { type: tags.picture.format });
          meta.cover = await uploadCover(tags.title || "import", pic, tags.picture.format);
        }
      } catch {}
      await saveUploads([{ pathname: data.pathname, meta }], targetPlaylist);
      await refreshSongs();
    });
  }

  async function searchArtwork(q: string) {
    setArtResults(null);
    const res = await fetch(`/api/artwork?q=${encodeURIComponent(q)}`);
    const data = (await res.json()) as { results?: ArtworkResult[] };
    setArtResults(data.results ?? []);
  }

  function openArtSearch(song: PlayerSong) {
    // Nettoie le titre (spedup, remix…) pour mieux trouver l'original
    const q = `${song.title} ${song.artist ?? ""}`
      .replace(/\(([^)]*)\)|\[([^\]]*)\]/g, " ")
      .replace(/\b(spedup|sped up|slowed|ultraslowed|remix(ed)?|mixed|instrumental|breakcore|glitchcore)\b/gi, " ")
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    setMenuFor(null);
    setArtFor(song);
    setArtQuery(q);
    searchArtwork(q);
  }

  async function pickArtwork(song: PlayerSong, art: ArtworkResult) {
    setArtFor(null);
    await run("Pochette en cours d'ajout…", async () => {
      const res = await fetch("/api/cover-from-url", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pathname: song.pathname, imageUrl: art.image }),
      });
      const data = (await res.json()) as { cover?: string; error?: string };
      if (!data.cover) throw new Error(data.error || "Échec");
      await setSongMeta(song.pathname, { cover: data.cover, artist: song.artist ? undefined : art.artist });
    });
  }

  async function onNewPlaylist(addSong?: PlayerSong) {
    const name = window.prompt("Nom de la playlist");
    if (!name?.trim()) return;
    await run("Création de la playlist…", async () => {
      const id = await createPlaylist(name);
      if (addSong) await addToPlaylist(id, addSong.pathname);
      else setView(id);
    });
  }

  async function onDelete(song: PlayerSong) {
    if (!window.confirm(`Supprimer « ${song.title} » de ta bibliothèque ?`)) return;
    if (song.url === currentUrl) {
      audioRef.current?.pause();
      setCurrentUrl(null);
    }
    await run("Suppression…", () => deleteSong(song.pathname));
  }

  async function onRename(song: PlayerSong) {
    const title = window.prompt("Titre", song.title);
    if (title === null) return;
    const artist = window.prompt("Artiste (laisser vide pour aucun)", song.artist ?? "");
    if (artist === null) return;
    await run("Enregistrement…", () => setSongMeta(song.pathname, { title, artist }));
  }

  type DeckEvent = SyntheticEvent<HTMLAudioElement>;
  // Seule la platine du son en cours compte ; l'autre prépare le son suivant ou finit de s'effacer
  const live = (fn: (audio: HTMLAudioElement) => void) => (e: DeckEvent) => {
    if (e.currentTarget === audioRef.current) fn(e.currentTarget);
  };
  const deckEvents = {
    onPlay: live((audio) => {
      setPlaying(true);
      setBlocked(false);
      wakeGraph();
      listen.current.lastT = audio.currentTime;
      listen.current.lastAt = Date.now();
    }),
    onPause: live((audio) => {
      // Arrivé au bout, le navigateur signale aussi une pause : le mélange en cours doit continuer
      if (audio.ended && mixer.current?.busy) return;
      mixer.current?.cancel();
      setPlaying(false);
      saveResume();
    }),
    onSeeked: live(changed),
    onTimeUpdate: live((audio) => {
      if (resumeAt.current != null) return;
      if (Date.now() - lastResumeSave.current > 3000) saveResume();
      setTime(audio.currentTime);
      trackTime(audio.currentTime, audio.duration);
      mixer.current?.tick();
    }),
    onLoadedMetadata: live((audio) => {
      setDuration(audio.duration);
      const t = resumeAt.current;
      if (t == null) return;
      resumeAt.current = null;
      // Son arrêté tout à la fin : on le reprend au début
      audio.currentTime = t < audio.duration - 2 ? t : 0;
    }),
    onEnded: live((audio) => {
      trackTime(audio.duration, audio.duration);
      if (mixer.current?.busy) return;
      if (repeat) {
        newListen(currentUrl);
        audio.currentTime = 0;
        audio.play();
      } else step(1);
    }),
  };

  const inPlaylist = (song: PlayerSong) => playlists.filter((p) => p.songs.includes(song.pathname));

  return (
    <div className="app">
      <header className="top">
        <h1>
          <img className="logo" src="/logo-192.png?v=2" alt="" />
          Mewzic
        </h1>
        <div className="top-actions">
          <button className={`ghost ${target ? "on" : ""}`} onClick={openDevices} title="Contrôler un autre appareil">
            🖥
          </button>
          <button className="primary" onClick={() => fileRef.current?.click()}>
            + Ajouter
          </button>
          <button className="ghost small link-btn" onClick={importFromLink} title="Importer depuis un lien">
            🔗 Lien
          </button>
          <form action={logout}>
            <button className="ghost" title="Se déconnecter">⎋</button>
          </form>
        </div>
        <input ref={fileRef} type="file" accept={AUDIO_ACCEPT} multiple hidden onChange={(e) => onFiles(e.target.files)} />
        <input ref={coverRef} type="file" accept="image/*" hidden onChange={(e) => onCoverFile(e.target.files)} />
      </header>

      <nav className="tabs">
        <button className={view === "all" ? "chip on" : "chip"} onClick={() => setView("all")}>
          Tous les sons
        </button>
        <button className={view === "liked" ? "chip on" : "chip"} onClick={() => setView("liked")}>
          ♥ Aimés{likedList.length ? ` (${likedList.length})` : ""}
        </button>
        <button className={view === "stats" ? "chip on" : "chip"} onClick={() => setView("stats")}>
          📊 Stats
        </button>
        {playlists.map((p) => (
          <button key={p.id} className={view === p.id ? "chip on" : "chip"} onClick={() => setView(p.id)}>
            {p.name}
          </button>
        ))}
        <button className="chip add" onClick={() => onNewPlaylist()}>
          + Playlist
        </button>
      </nav>

      {playlist && (
        <section className="pl-head">
          <div>
            <h2>{playlist.name}</h2>
            <p>
              {playlist.songs.length} son{playlist.songs.length > 1 ? "s" : ""}
            </p>
          </div>
          <div className="pl-actions">
            <button className="primary" disabled={!viewSongs.length} onClick={() => viewSongs[0] && ui.playSong(viewSongs[0], viewSongs)}>
              ▶ Lire
            </button>
            <button
              className="ghost small"
              onClick={() => {
                const name = window.prompt("Nouveau nom", playlist.name);
                if (name?.trim()) run("Renommage…", () => renamePlaylist(playlist.id, name));
              }}
            >
              Renommer
            </button>
            <button
              className="ghost small danger"
              onClick={() => {
                if (window.confirm(`Supprimer la playlist « ${playlist.name} » ? Les sons restent dans ta bibliothèque.`))
                  run("Suppression…", async () => {
                    await deletePlaylist(playlist.id);
                    setView("all");
                  });
              }}
            >
              Supprimer
            </button>
          </div>
        </section>
      )}

      {uploads.length > 0 && (
        <ul className="uploads">
          {uploads.map((u, i) => (
            <li key={i}>
              <span className="name">{u.name}</span>
              {u.error ? (
                <span className="error">{u.error}</span>
              ) : (
                <span className="bar">
                  <span style={{ width: `${u.progress}%` }} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {view === "stats" ? (
        <section className="stats">
          <div className="stat-cards">
            <div>
              <strong>{totalPlays}</strong>
              <span>écoutes</span>
            </div>
            <div>
              <strong>{formatDuration(totalSeconds)}</strong>
              <span>de musique</span>
            </div>
            <div>
              <strong>{Object.values(mergedStats).filter((v) => v.plays > 0).length}</strong>
              <span>sons écoutés</span>
            </div>
          </div>

          <h3>Les plus écoutés</h3>
          {topSongs.length === 0 ? (
            <p className="empty">Pas encore d'écoutes. Un son compte après 30 secondes de lecture.</p>
          ) : (
            <ol className="songs ranking">
              {topSongs.map(({ song, plays, seconds }, i) => (
                <li key={song.pathname}>
                  <button className="song" onClick={() => ui.playSong(song, topSongs.map((x) => x.song))}>
                    <span className="rank">{i + 1}</span>
                    <Cover song={song} />
                    <span className="meta">
                      <span className="title">{song.title}</span>
                      <span className="artist">
                        {plays} écoute{plays > 1 ? "s" : ""} · {formatDuration(seconds)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}

          <h3>Écoutés récemment</h3>
          {recent.length === 0 ? (
            <p className="empty">Rien pour l'instant.</p>
          ) : (
            <ul className="songs">
              {recent.map(({ song, t }) => (
                <li key={song.pathname + t}>
                  <button className="song" onClick={() => ui.playSong(song, recent.map((x) => x.song))}>
                    <Cover song={song} />
                    <span className="meta">
                      <span className="title">{song.title}</span>
                      <span className="artist">{ago(t)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {totalPlays > 0 && (
            <button
              className="ghost small danger reset-stats"
              onClick={() => {
                if (window.confirm("Remettre toutes les stats à zéro ?"))
                  run("Remise à zéro…", async () => {
                    await resetStats();
                    savePending({ plays: {}, seconds: {}, history: [] });
                  });
              }}
            >
              Remettre les stats à zéro
            </button>
          )}
        </section>
      ) : (
      <>
      <input
        className="search"
        type="search"
        placeholder="Rechercher un titre ou un artiste"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {viewSongs.length === 0 ? (
        <p className="empty">
          {view === "liked"
            ? "Aucun son aimé pour l'instant. Touche le ♡ à côté d'un son pour l'ajouter ici."
            : playlist
            ? "Cette playlist est vide. Ajoute des sons avec le bouton ⋯ à côté d'un son, ou uploade directement ici."
            : songs.length
              ? "Aucun résultat."
              : "Aucun son pour l'instant. Appuie sur « + Ajouter » pour uploader tes fichiers."}
        </p>
      ) : (
        <ul className="songs">
          {viewSongs.map((song) => (
            <li key={song.url} className={song.pathname === ui.song?.pathname ? "active" : ""}>
              <button className="song" onClick={() => ui.playSong(song, viewSongs)}>
                <Cover song={song} />
                <span className="meta">
                  <span className="title">
                    {song.pathname === ui.song?.pathname && ui.playing ? "♪ " : ""}
                    {song.title}
                  </span>
                  {song.artist && <span className="artist">{song.artist}</span>}
                </span>
              </button>
              <button
                className={`ghost heart ${likedSet.has(song.pathname) ? "liked" : ""}`}
                onClick={() => toggleLike(song)}
                title={likedSet.has(song.pathname) ? "Ne plus aimer" : "Aimer"}
              >
                {likedSet.has(song.pathname) ? "♥" : "♡"}
              </button>
              <button className="ghost small" onClick={() => setMenuFor(song)} title="Options">
                ⋯
              </button>
            </li>
          ))}
        </ul>
      )}
      </>
      )}

      {showSpeed && (
        <div className="sheet-backdrop" onClick={() => setShowSpeed(false)}>
          <div className="sheet dj" onClick={(e) => e.stopPropagation()}>
            <p className="dj-title">🎧 Mode DJ</p>

            <p className="sheet-label">Mix auto{ui.mix ? (ui.mixLen ? ` · ${ui.mixLen} s` : " · durée auto") : ""}</p>
            <div className="speed-row dj-row">
              <button className={ui.mix ? "chip on" : "chip"} onClick={toggleMix} aria-pressed={!!ui.mix}>
                {ui.mix ? "Activé" : "Désactivé"}
              </button>
              <input
                type="range"
                min={MIX_MIN}
                max={MIX_MAX}
                step={1}
                value={ui.mixLen || 10}
                disabled={!ui.mix}
                onChange={(e) => ui.set({ mixLen: Number(e.target.value) })}
                aria-label="Durée du mix en secondes"
              />
              {ui.mix && (
                <button className={ui.mixLen ? "chip" : "chip on"} onClick={() => ui.set({ mixLen: ui.mixLen ? MIX_AUTO : 10 })} aria-pressed={!ui.mixLen}>
                  Durée auto
                </button>
              )}
            </div>
            {ui.mix && !target && (
              <div className="sheet-chips dj-quick">
                <button className={cross ? "chip on" : "chip"} onClick={() => {
                    localStorage.removeItem(MASH_TRIES);
                    setCross(!cross);
                  }} aria-pressed={cross}>
                  🎤 Croiser les voix
                </button>
              </div>
            )}
            <p className="sheet-hint">{mixHint}</p>
            {ui.mix && !target && (mash.status || mashLate) && (
              <p className="sheet-hint">{mash.status ?? "Voix pas croisées cette fois : elles n'étaient pas prêtes à temps. Reviens en arrière dans le son pour réessayer."}</p>
            )}
            {ui.mix && !target && mixPlan && time < mixPlan.out - 10 * speed && (
              <div className="sheet-chips dj-quick">
                <button
                  className="chip"
                  onClick={() => {
                    ui.seek(mixPlan.out - 8 * speed);
                    if (!playing) togglePlay();
                  }}
                >
                  ⏩ Écouter l'enchaînement
                </button>
              </div>
            )}

            <p className="sheet-label">Vitesse · {speedLabel}</p>
            <div className="sheet-chips">
              {speedPresets.map(([label, v]) => (
                <button key={label} className={Math.abs(ui.speed - v) < 0.001 ? "chip on" : "chip"} onClick={() => ui.set({ speed: v })}>
                  {label}
                </button>
              ))}
              <button className={ui.reverb ? "chip on" : "chip"} onClick={() => ui.set({ reverb: !ui.reverb })}>
                Réverbe
              </button>
            </div>
            <div className="speed-row dj-row">
              <button className="ghost small" onClick={() => ui.set({ speed: Math.max(0.5, Math.round((ui.speed - 0.01) * 100) / 100) })}>
                −
              </button>
              <input
                type="range"
                min={0.5}
                max={1.5}
                step={0.01}
                value={ui.speed}
                onChange={(e) => ui.set({ speed: Number(e.target.value) })}
                aria-label="Vitesse"
              />
              <button className="ghost small" onClick={() => ui.set({ speed: Math.min(1.5, Math.round((ui.speed + 0.01) * 100) / 100) })}>
                +
              </button>
            </div>

            <p className="sheet-label">Volume · {Math.round(shownVolume * 100)} %</p>
            <div className="sheet-chips">
              {[1, 1.5, 2, 3].map((v) => (
                <button key={v} className={shownVolume === v ? "chip on" : "chip"} onClick={() => changeVolume(v)}>
                  {v * 100} %
                </button>
              ))}
            </div>
            <div className="speed-row dj-row">
              <button className="ghost small" onClick={() => changeVolume(shownVolume - 0.1)} aria-label="Baisser le volume">
                −
              </button>
              <input
                type="range"
                min={0}
                max={MAX_VOLUME}
                step={0.01}
                value={shownVolume}
                onChange={(e) => changeVolume(Number(e.target.value))}
                aria-label="Volume DJ"
              />
              <button className="ghost small" onClick={() => changeVolume(shownVolume + 0.1)} aria-label="Monter le volume">
                +
              </button>
            </div>

            <p className="sheet-label">Bass boost{ui.bassOn ? ` · +${ui.bassDb} dB` : ""}</p>
            <div className="speed-row dj-row">
              <button className={ui.bassOn ? "chip on" : "chip"} onClick={() => ui.set({ bassOn: !ui.bassOn })}>
                {ui.bassOn ? "Activé" : "Désactivé"}
              </button>
              <input
                type="range"
                min={3}
                max={18}
                step={1}
                value={ui.bassDb}
                onChange={(e) => {
                  ui.set({ bassDb: Number(e.target.value), bassOn: true });
                }}
                aria-label="Puissance des basses"
              />
            </div>

            <p className="sheet-label">
              Boucle{looping ? ` · ${formatTime(ui.loopA!)} → ${formatTime(ui.loopB!)}` : ui.loopA != null ? ` · début ${formatTime(ui.loopA)}` : ""}
            </p>
            <div className="sheet-chips">
              <button className={ui.loopA != null ? "chip on" : "chip"} onClick={ui.loopStart} disabled={!ui.song}>
                A · début ici
              </button>
              <button className={looping ? "chip on" : "chip"} onClick={ui.loopEnd} disabled={!ui.song}>
                B · fin ici
              </button>
              {(ui.loopA != null || ui.loopB != null) && (
                <button className="chip" onClick={ui.loopClear}>
                  ✕ Arrêter
                </button>
              )}
            </div>
            <div className="sheet-chips dj-quick">
              {[2, 4, 8, 16].map((sec) => (
                <button key={sec} className="chip" onClick={() => ui.loopQuick(sec)} disabled={!ui.song}>
                  {sec} s
                </button>
              ))}
            </div>
            <p className="sheet-hint">
              Appuie sur A au début du passage puis sur B à la fin, ou choisis une durée pour boucler à partir de maintenant.
            </p>

            <button className="sheet-item close" onClick={() => setShowSpeed(false)}>
              Fermer
            </button>
          </div>
        </div>
      )}

      {showQueue && (
        <div className="sheet-backdrop" onClick={() => setShowQueue(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <p className="sheet-label">En cours</p>
            {ui.song ? (
              <div className="q-row">
                <Cover song={ui.song} size={40} />
                <span className="meta">
                  <span className="title">{ui.song.title}</span>
                  {ui.song.artist && <span className="artist">{ui.song.artist}</span>}
                </span>
              </div>
            ) : (
              <p className="sheet-hint">Rien en lecture.</p>
            )}

            <div className="q-head">
              <p className="sheet-label">Dans la file</p>
              {ui.manual.length > 0 && (
                <button className="ghost small" onClick={() => ui.set({ upNext: [] })}>
                  Vider
                </button>
              )}
            </div>
            {ui.manual.length === 0 ? (
              <p className="sheet-hint">Utilise ⋯ → « Lire ensuite » ou « Ajouter à la file d'attente » sur un son.</p>
            ) : (
              ui.manual.map((song, i) => (
                <div className="q-row" key={song.pathname}>
                  <Cover song={song} size={40} />
                  <span className="meta">
                    <span className="title">{song.title}</span>
                    {song.artist && <span className="artist">{song.artist}</span>}
                  </span>
                  <button
                    className="ghost small"
                    disabled={i === 0}
                    onClick={() => {
                      const n = ui.manual.map((s) => s.pathname);
                      [n[i - 1], n[i]] = [n[i], n[i - 1]];
                      ui.set({ upNext: n });
                    }}
                    title="Monter"
                  >
                    ↑
                  </button>
                  <button className="ghost small" onClick={() => ui.set({ upNext: ui.upNext.filter((p) => p !== song.pathname) })} title="Retirer">
                    ✕
                  </button>
                </div>
              ))
            )}

            {ui.rest.length > 0 && (
              <>
                <p className="sheet-label">Ensuite</p>
                {ui.rest.map((song) => (
                  <button className="q-row q-btn" key={song.pathname} onClick={() => ui.playSong(song)}>
                    <Cover song={song} size={40} />
                    <span className="meta">
                      <span className="title">{song.title}</span>
                      {song.artist && <span className="artist">{song.artist}</span>}
                    </span>
                  </button>
                ))}
              </>
            )}
            {ui.shuffle && <p className="sheet-hint">Mode aléatoire activé : la suite est tirée au hasard après la file.</p>}
            <button className="sheet-item close" onClick={() => setShowQueue(false)}>
              Fermer
            </button>
          </div>
        </div>
      )}

      {menuFor && (
        <div className="sheet-backdrop" onClick={() => setMenuFor(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <Cover song={menuFor} size={56} />
              <div className="meta">
                <span className="title">{menuFor.title}</span>
                {menuFor.artist && <span className="artist">{menuFor.artist}</span>}
              </div>
            </div>

            <p className="sheet-label">Ajouter à une playlist</p>
            <div className="sheet-chips">
              {playlists.map((p) => {
                const has = p.songs.includes(menuFor.pathname);
                return (
                  <button
                    key={p.id}
                    className={has ? "chip on" : "chip"}
                    onClick={() =>
                      run(has ? "Retrait…" : "Ajout…", () =>
                        has ? removeFromPlaylist(p.id, menuFor.pathname) : addToPlaylist(p.id, menuFor.pathname),
                      )
                    }
                  >
                    {has ? "✓ " : ""}
                    {p.name}
                  </button>
                );
              })}
              <button className="chip add" onClick={() => onNewPlaylist(menuFor)}>
                + Nouvelle
              </button>
            </div>
            {inPlaylist(menuFor).length > 0 && (
              <p className="sheet-hint">Touche une playlist cochée pour en retirer le son.</p>
            )}

            {playlist && playlist.songs.includes(menuFor.pathname) && (
              <div className="sheet-row">
                <button onClick={() => run("Déplacement…", () => moveInPlaylist(playlist.id, menuFor.pathname, -1))}>
                  ↑ Monter
                </button>
                <button onClick={() => run("Déplacement…", () => moveInPlaylist(playlist.id, menuFor.pathname, 1))}>
                  ↓ Descendre
                </button>
              </div>
            )}

            <button
              className="sheet-item"
              onClick={() => {
                coverTarget.current = menuFor;
                coverRef.current?.click();
              }}
            >
              🖼 Choisir une pochette (image)
            </button>
            <button className="sheet-item" onClick={() => playNext(menuFor)}>
              ⏭ Lire ensuite
            </button>
            <button className="sheet-item" onClick={() => addToQueue(menuFor)}>
              ☰ Ajouter à la file d'attente
            </button>
            <button className="sheet-item" onClick={() => openArtSearch(menuFor)}>
              🌐 Chercher une pochette en ligne
            </button>
            <button className="sheet-item" onClick={() => extractCover(menuFor)}>
              🔎 Récupérer la pochette du fichier
            </button>
            {menuFor.cover && (
              <button className="sheet-item" onClick={() => run("Retrait…", () => setSongMeta(menuFor.pathname, { cover: "" }))}>
                Retirer la pochette
              </button>
            )}
            <button className="sheet-item" onClick={() => onRename(menuFor)}>
              ✎ Modifier titre et artiste
            </button>
            <button
              className="sheet-item danger"
              onClick={() => {
                const s = menuFor;
                setMenuFor(null);
                onDelete(s);
              }}
            >
              ✕ Supprimer le son
            </button>
            <button className="sheet-item close" onClick={() => setMenuFor(null)}>
              Fermer
            </button>
          </div>
        </div>
      )}

      {artFor && (
        <div className="sheet-backdrop" onClick={() => setArtFor(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <p className="sheet-label">Pochette pour « {artFor.title} »</p>
            <form
              className="art-search"
              onSubmit={(e) => {
                e.preventDefault();
                searchArtwork(artQuery);
              }}
            >
              <input className="search" type="search" value={artQuery} onChange={(e) => setArtQuery(e.target.value)} />
              <button className="primary" type="submit">
                Chercher
              </button>
            </form>
            {artResults === null ? (
              <p className="sheet-hint">Recherche…</p>
            ) : artResults.length === 0 ? (
              <p className="sheet-hint">Rien trouvé. Essaie avec le nom de l'artiste ou un autre mot.</p>
            ) : (
              <div className="art-grid">
                {artResults.map((a) => (
                  <button key={a.image} className="art" onClick={() => pickArtwork(artFor, a)} title={`${a.title} – ${a.artist}`}>
                    <img src={a.thumb} alt="" />
                    <span>{a.title}</span>
                    <span className="artist">{a.artist}</span>
                  </button>
                ))}
              </div>
            )}
            <button className="sheet-item close" onClick={() => setArtFor(null)}>
              Fermer
            </button>
          </div>
        </div>
      )}

      {busy && <div className="toast">{busy}</div>}

      {fullView && (
        <div className="full">
          {ui.song?.cover && <BlurBg src={ui.song.cover} />}
          <div className="full-shade" />
          <div className="full-top">
            <button className="ghost" onClick={() => setFullView(false)} title="Réduire (Échap)">
              ⌄
            </button>
            <span className="full-ctx">{target ? `🖥 ${target.name}` : mixing ? "Mix en cours…" : playlist?.name ?? (view === "liked" ? "Aimés" : "Mewzic")}</span>
            <button className="ghost" onClick={toggleBrowserFullscreen} title={deviceFs ? "Quitter le plein écran" : "Plein écran de l'appareil"}>
              {deviceFs ? "🗗" : "⛶"}
            </button>
          </div>
          <div className="full-cover">
            <Cover song={ui.song} size={420} />
          </div>
          <div className="full-info">
            <div className="meta">
              <span className="title">{ui.song ? ui.song.title : "Choisis un son"}</span>
              {ui.song?.artist && <span className="artist">{ui.song.artist}</span>}
            </div>
            {ui.song && (
              <button
                className={`ghost heart big ${likedSet.has(ui.song.pathname) ? "liked" : ""}`}
                onClick={() => ui.song && toggleLike(ui.song)}
                title={likedSet.has(ui.song.pathname) ? "Ne plus aimer" : "Aimer"}
              >
                {likedSet.has(ui.song.pathname) ? "♥" : "♡"}
              </button>
            )}
          </div>
          <div className="seek full-seek">
            <span>{formatTime(ui.time)}</span>
            <input
              type="range"
              min={0}
              max={ui.duration || 0}
              step={0.1}
              value={ui.time}
              onChange={(e) => {
                ui.seek(Number(e.target.value));
              }}
            />
            <span>{formatTime(ui.duration)}</span>
          </div>
          <div className="controls full-controls">
            <button className={`ghost ${ui.shuffle ? "on" : ""}`} onClick={() => ui.set({ shuffle: !ui.shuffle })} title="Aléatoire">
              ⤮
            </button>
            <button className="ghost" onClick={() => ui.step(-1)} title="Précédent">
              ⏮
            </button>
            <button className="play big" onClick={ui.togglePlay} title={ui.playing ? "Pause" : "Lecture"}>
              {ui.playing ? "❚❚" : "▶"}
            </button>
            <button className="ghost" onClick={() => ui.step(1)} title="Suivant">
              ⏭
            </button>
            <button className={`ghost ${ui.repeat ? "on" : ""}`} onClick={() => ui.set({ repeat: !ui.repeat })} title="Répéter le son">
              ↻
            </button>
          </div>
          {target && (
            <div className="seek full-seek" title="Volume de l'autre appareil">
              <button className="ghost small" onClick={() => ui.set({ muted: !ui.muted })} aria-label={ui.muted ? "Remettre le son" : "Couper le son"}>
                {volumeIcon}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={Math.min(1, shownVolume)}
                onChange={(e) => changeVolume(Number(e.target.value))}
                aria-label="Volume de l'autre appareil"
              />
              <span>{Math.round(shownVolume * 100)}%</span>
            </div>
          )}
          <div className="full-extra">
            <button className={djActive ? "chip on" : "chip"} onClick={() => setShowSpeed(true)}>
              🎧 DJ
            </button>
            <button className={ui.mix ? "chip on" : "chip"} onClick={toggleMix} aria-pressed={!!ui.mix}>
              Mix auto
            </button>
            {speedPresets.map(([label, v]) => (
              <button key={label} className={Math.abs(ui.speed - v) < 0.001 ? "chip on" : "chip"} onClick={() => ui.set({ speed: v })}>
                {label}
              </button>
            ))}
            <button
              className="chip"
              onClick={() => {
                setShowQueue(true);
              }}
            >
              ☰ File{ui.upNext.length ? ` (${ui.upNext.length})` : ""}
            </button>
          </div>
        </div>
      )}

      {showDevices && (
        <div className="sheet-backdrop" onClick={() => setShowDevices(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <p className="sheet-label">Où jouer la musique</p>
            <button className="q-row q-btn device" onClick={() => chooseDevice(null)}>
              <span className="device-icon">🎵</span>
              <span className="meta">
                <span className="title">Cet appareil</span>
              </span>
              {!target && <span className="device-on">✓</span>}
            </button>
            {remote.devices.map((d) => (
              <button className="q-row q-btn device" key={d.id} onClick={() => chooseDevice(d.id)}>
                <span className="device-icon">{d.kind === "pc" ? "🖥" : "📱"}</span>
                <span className="meta">
                  <span className="title">{d.name}</span>
                  <span className="artist">
                    {d.state.song ? `${d.state.playing ? "Joue" : "En pause"} · ${d.state.song.title}` : "Rien en lecture"}
                  </span>
                </span>
                {target?.id === d.id && <span className="device-on">✓</span>}
              </button>
            ))}
            {remote.devices.length === 0 && (
              <p className="sheet-hint">Aucun autre appareil trouvé. Ouvre Mewzic sur ton PC (l'app ou le site) : il apparaîtra ici.</p>
            )}
            <button className="sheet-item close" onClick={() => setShowDevices(false)}>
              Fermer
            </button>
          </div>
        </div>
      )}

      <footer className="player">
        {target ? (
          <div className="remote-bar on">
            <span>{target.state.blocked ? `Clique une fois dans Mewzic sur ${target.name} pour autoriser le son` : `Tu contrôles : ${target.name}`}</span>
            <button onClick={() => chooseDevice(null)}>Arrêter</button>
          </div>
        ) : (
          suggested && (
            <div className="remote-bar">
              <span>
                {suggested.name} joue « {suggested.state.song?.title} »
              </span>
              <button onClick={() => chooseDevice(suggested.id)}>Contrôler</button>
            </div>
          )
        )}
        {ui.song && (
          <div className="mini-progress" aria-hidden>
            <span style={{ width: `${ui.duration ? Math.min(100, (ui.time / ui.duration) * 100) : 0}%` }} />
          </div>
        )}
        <div className="now" onClick={() => ui.song && setFullView(true)} title={ui.song ? "Ouvrir en plein écran" : undefined}>
          <Cover song={ui.song} size={48} />
          <div className="meta">
            <span className="title">{ui.song ? ui.song.title : "Choisis un son"}</span>
            {ui.song?.artist && <span className="artist">{ui.song.artist}</span>}
          </div>
          {ui.song && (
            <button className="play mini-only" onClick={(e) => { e.stopPropagation(); ui.togglePlay(); }} title={ui.playing ? "Pause" : "Lecture"}>
              {ui.playing ? "❚❚" : "▶"}
            </button>
          )}
          {ui.song && (
            <button className="ghost mini-only" onClick={(e) => { e.stopPropagation(); ui.step(1); }} title="Suivant">
              ⏭
            </button>
          )}
          {ui.song && (
            <button className="ghost expand" onClick={(e) => { e.stopPropagation(); setFullView(true); }} title="Plein écran">
              ⤢
            </button>
          )}
          {ui.song && (
            <button
              className={`ghost heart ${likedSet.has(ui.song.pathname) ? "liked" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                ui.song && toggleLike(ui.song);
              }}
              title={likedSet.has(ui.song.pathname) ? "Ne plus aimer" : "Aimer"}
            >
              {likedSet.has(ui.song.pathname) ? "♥" : "♡"}
            </button>
          )}
        </div>
        <div className="seek">
          <span>{formatTime(ui.time)}</span>
          <input
            type="range"
            min={0}
            max={ui.duration || 0}
            step={0.1}
            value={ui.time}
            onChange={(e) => {
              ui.seek(Number(e.target.value));
            }}
          />
          <span>{formatTime(ui.duration)}</span>
        </div>
        <div className="controls">
          <button className={`ghost ${ui.shuffle ? "on" : ""}`} onClick={() => ui.set({ shuffle: !ui.shuffle })} title="Aléatoire">
            ⤮
          </button>
          <button className="ghost" onClick={() => ui.step(-1)} title="Précédent">
            ⏮
          </button>
          <button className="play" onClick={ui.togglePlay} title={ui.playing ? "Pause" : "Lecture"}>
            {ui.playing ? "❚❚" : "▶"}
          </button>
          <button className="ghost" onClick={() => ui.step(1)} title="Suivant">
            ⏭
          </button>
          <button className={`ghost ${ui.repeat ? "on" : ""}`} onClick={() => ui.set({ repeat: !ui.repeat })} title="Répéter le son">
            ↻
          </button>
          <button
            className={`ghost ${showQueue ? "on" : ""} queue-btn`}
            onClick={() => setShowQueue((v) => !v)}
            title="File d'attente"
          >
            ☰{ui.upNext.length > 0 && <span className="badge">{ui.upNext.length}</span>}
          </button>
          <button
            className={`ghost speed-btn ${showSpeed || djActive ? "on" : ""}`}
            onClick={() => {
              setShowSpeed(true);
              setShowVolume(false);
            }}
            title="Mode DJ (mix auto, vitesse, volume, bass boost, boucle)"
          >
            🎧{ui.speed !== 1 ? ` ${speedLabel}` : ""}
          </button>
          <div className="volume">
            <button
              className={`ghost ${showVolume ? "on" : ""}`}
              onClick={() => {
                setShowVolume((v) => !v);
                setShowSpeed(false);
              }}
              title="Volume"
            >
              {volumeIcon}
            </button>
            {showVolume && (
              <div className="volume-pop">
                <button className="ghost small" onClick={() => ui.set({ muted: !ui.muted })} title={ui.muted ? "Remettre le son" : "Couper le son"}>
                  {ui.muted ? "🔇" : "🔊"}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={Math.min(1, shownVolume)}
                  onChange={(e) => changeVolume(Number(e.target.value))}
                  aria-label="Volume"
                />
                <span>{Math.round(shownVolume * 100)}%</span>
              </div>
            )}
          </div>
        </div>
        <audio ref={deckA} crossOrigin="anonymous" preload="metadata" {...deckEvents} />
        <audio ref={deckB} crossOrigin="anonymous" preload="metadata" {...deckEvents} />
      </footer>
    </div>
  );
}
