"use client";

import { upload } from "@vercel/blob/client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  deleteSong,
  logout,
  moveInPlaylist,
  refreshSongs,
  saveUploads,
  removeFromPlaylist,
  renamePlaylist,
  setLiked,
  setSongMeta,
} from "@/app/actions";
import type { Playlist } from "@/lib/library";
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

function Cover({ song, size = 44 }: { song: PlayerSong | null; size?: number }) {
  const letter = song?.title.trim().charAt(0).toUpperCase() || "♪";
  if (song?.cover) {
    return <img className="cover" src={song.cover} alt="" loading="lazy" decoding="async" width={size} height={size} style={{ width: size, height: size }} />;
  }
  const hue = song ? [...song.pathname].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7) : 330;
  return (
    <span
      className="cover placeholder"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `linear-gradient(135deg, hsl(${hue} 70% 45%), hsl(${(hue + 50) % 360} 70% 30%))` }}
    >
      {letter}
    </span>
  );
}

export default function Player({
  songs,
  playlists,
  liked,
}: {
  songs: PlayerSong[];
  playlists: Playlist[];
  liked: string[];
}) {
  const router = useRouter();
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const coverTarget = useRef<PlayerSong | null>(null);

  const [view, setView] = useState<string>("all"); // "all" ou id de playlist
  const [query, setQuery] = useState("");
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [queue, setQueue] = useState<PlayerSong[]>([]);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [menuRaw, setMenuFor] = useState<PlayerSong | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [showVolume, setShowVolume] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [reverb, setReverb] = useState(false);
  const [showSpeed, setShowSpeed] = useState(false);
  const audioGraph = useRef<{ ctx: AudioContext; wet: GainNode } | null>(null);
  const [artFor, setArtFor] = useState<PlayerSong | null>(null);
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
    if (view !== "all" && view !== "liked" && !playlist) setView("all");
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

  const playSong = useCallback((song: PlayerSong, list?: PlayerSong[]) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (list) setQueue(list);
    setCurrentUrl(song.url);
    audio.src = song.url;
    audio.preservesPitch = false;
    audio.playbackRate = Number(localStorage.getItem("muisic-speed")) || 1;
    audio.play().catch(() => setPlaying(false));
  }, []);

  const step = useCallback(
    (dir: 1 | -1) => {
      const q = queue.length ? queue : viewSongs;
      if (!q.length) return;
      if (shuffle && q.length > 1) {
        let next: PlayerSong;
        do next = q[Math.floor(Math.random() * q.length)];
        while (next.url === currentUrl);
        playSong(next);
        return;
      }
      const i = q.findIndex((s) => s.url === currentUrl);
      playSong(q[(i + dir + q.length) % q.length]);
    },
    [queue, viewSongs, shuffle, currentUrl, playSong],
  );

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentUrl) {
      if (viewSongs[0]) playSong(viewSongs[0], viewSongs);
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }, [currentUrl, viewSongs, playSong]);

  // Volume mémorisé entre les visites
  useEffect(() => {
    const v = Number(localStorage.getItem("muisic-volume"));
    if (Number.isFinite(v) && v >= 0 && v <= 1 && localStorage.getItem("muisic-volume") !== null) setVolume(v);
    setMuted(localStorage.getItem("muisic-muted") === "1");
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio) {
      audio.volume = volume;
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
    const audio = audioRef.current;
    if (audio) {
      audio.preservesPitch = false;
      audio.playbackRate = speed;
    }
    localStorage.setItem("muisic-speed", String(speed));
  }, [speed, currentUrl]);

  // Réverbe : réponse impulsionnelle générée, branchée seulement si on l'active
  useEffect(() => {
    localStorage.setItem("muisic-reverb", reverb ? "1" : "0");
    const audio = audioRef.current;
    if (!audio) return;
    if (reverb && !audioGraph.current) {
      const ctx = new AudioContext();
      const src = ctx.createMediaElementSource(audio);
      const len = Math.floor(ctx.sampleRate * 2.8);
      const ir = ctx.createBuffer(2, len, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const d = ir.getChannelData(c);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
      }
      const conv = ctx.createConvolver();
      conv.buffer = ir;
      const wet = ctx.createGain();
      const dry = ctx.createGain();
      dry.gain.value = 0.85;
      src.connect(dry).connect(ctx.destination);
      src.connect(conv).connect(wet).connect(ctx.destination);
      audioGraph.current = { ctx, wet };
    }
    const g = audioGraph.current;
    if (g) {
      g.wet.gain.value = reverb ? 0.45 : 0;
      if (g.ctx.state === "suspended") g.ctx.resume().catch(() => {});
    }
  }, [reverb]);

  const speedPresets: [string, number][] = [
    ["Slowed", 0.8],
    ["Normal", 1],
    ["Spedup", 1.25],
  ];
  const speedLabel = speed === 1 ? "1×" : `${speed.toFixed(2).replace(/0$/, "")}×`;

  const volumeIcon = muted || volume === 0 ? "🔇" : volume < 0.5 ? "🔉" : "🔊";

  // Contrôles sur l'écran de verrouillage du téléphone
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.metadata = current
      ? new MediaMetadata({
          title: current.title,
          artist: current.artist ?? "Muisic",
          album: playlist?.name ?? "Muisic",
          artwork: current.cover
            ? [{ src: current.cover, sizes: "512x512" }]
            : [{ src: "/icon.svg", sizes: "512x512", type: "image/svg+xml" }],
        })
      : null;
    ms.setActionHandler("play", () => audioRef.current?.play());
    ms.setActionHandler("pause", () => audioRef.current?.pause());
    ms.setActionHandler("previoustrack", () => step(-1));
    ms.setActionHandler("nexttrack", () => step(1));
    ms.setActionHandler("seekto", (d) => {
      if (audioRef.current && d.seekTime != null) audioRef.current.currentTime = d.seekTime;
    });
  }, [current, step, playlist]);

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

  // Récupère les pochettes intégrées de tous les sons qui n'en ont pas encore
  async function extractAllCovers() {
    const missing = songs.filter((s) => !s.cover);
    if (!missing.length) {
      setBusy("Tous les sons ont déjà une pochette");
      setTimeout(() => setBusy(null), 2500);
      return;
    }
    const found: { pathname: string; meta: { cover?: string; artist?: string } }[] = [];
    for (let i = 0; i < missing.length; i++) {
      const song = missing[i];
      setBusy(`Pochettes : ${i + 1}/${missing.length}…`);
      try {
        const blob = await fetch(song.url).then((r) => r.blob());
        const tags = await readTags(blob);
        if (!tags.picture) continue;
        const pic = new Blob([tags.picture.data as BlobPart], { type: tags.picture.format });
        const cover = await uploadCover(song.title, pic, tags.picture.format);
        found.push({ pathname: song.pathname, meta: { cover, artist: song.artist ? undefined : tags.artist } });
      } catch {
        // on passe au suivant
      }
    }
    if (found.length) await saveUploads(found, null);
    router.refresh();
    const none = missing.length - found.length;
    setBusy(
      `${found.length} pochette${found.length > 1 ? "s" : ""} ajoutée${found.length > 1 ? "s" : ""}` +
        (none ? `, ${none} son${none > 1 ? "s" : ""} sans pochette dans le fichier` : ""),
    );
    setTimeout(() => setBusy(null), 6000);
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

  const inPlaylist = (song: PlayerSong) => playlists.filter((p) => p.songs.includes(song.pathname));

  return (
    <div className="app">
      <header className="top">
        <h1>Muisic</h1>
        <div className="top-actions">
          <button className="primary" onClick={() => fileRef.current?.click()}>
            + Ajouter
          </button>
          <form action={logout}>
            <button className="ghost" title="Se déconnecter">⎋</button>
          </form>
        </div>
        <input ref={fileRef} type="file" accept="audio/*" multiple hidden onChange={(e) => onFiles(e.target.files)} />
        <input ref={coverRef} type="file" accept="image/*" hidden onChange={(e) => onCoverFile(e.target.files)} />
      </header>

      <nav className="tabs">
        <button className={view === "all" ? "chip on" : "chip"} onClick={() => setView("all")}>
          Tous les sons
        </button>
        <button className={view === "liked" ? "chip on" : "chip"} onClick={() => setView("liked")}>
          ♥ Aimés{likedList.length ? ` (${likedList.length})` : ""}
        </button>
        {playlists.map((p) => (
          <button key={p.id} className={view === p.id ? "chip on" : "chip"} onClick={() => setView(p.id)}>
            {p.name}
          </button>
        ))}
        <button className="chip add" onClick={() => onNewPlaylist()}>
          + Playlist
        </button>
        {songs.some((s) => !s.cover) && (
          <button className="chip add" disabled={!!busy} onClick={extractAllCovers}>
            🖼 Récupérer les pochettes
          </button>
        )}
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
            <button className="primary" disabled={!viewSongs.length} onClick={() => viewSongs[0] && playSong(viewSongs[0], viewSongs)}>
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
            <li key={song.url} className={song.url === currentUrl ? "active" : ""}>
              <button className="song" onClick={() => playSong(song, viewSongs)}>
                <Cover song={song} />
                <span className="meta">
                  <span className="title">
                    {song.url === currentUrl && playing ? "♪ " : ""}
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

      <footer className="player">
        <div className="now">
          <Cover song={current} size={48} />
          <div className="meta">
            <span className="title">{current ? current.title : "Choisis un son"}</span>
            {current?.artist && <span className="artist">{current.artist}</span>}
          </div>
          {current && (
            <button
              className={`ghost heart ${likedSet.has(current.pathname) ? "liked" : ""}`}
              onClick={() => toggleLike(current)}
              title={likedSet.has(current.pathname) ? "Ne plus aimer" : "Aimer"}
            >
              {likedSet.has(current.pathname) ? "♥" : "♡"}
            </button>
          )}
        </div>
        <div className="seek">
          <span>{formatTime(time)}</span>
          <input
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={time}
            onChange={(e) => {
              const t = Number(e.target.value);
              if (audioRef.current) audioRef.current.currentTime = t;
              setTime(t);
            }}
          />
          <span>{formatTime(duration)}</span>
        </div>
        <div className="controls">
          <button className={`ghost ${shuffle ? "on" : ""}`} onClick={() => setShuffle((s) => !s)} title="Aléatoire">
            ⤮
          </button>
          <button className="ghost" onClick={() => step(-1)} title="Précédent">
            ⏮
          </button>
          <button className="play" onClick={togglePlay} title={playing ? "Pause" : "Lecture"}>
            {playing ? "❚❚" : "▶"}
          </button>
          <button className="ghost" onClick={() => step(1)} title="Suivant">
            ⏭
          </button>
          <button className={`ghost ${repeat ? "on" : ""}`} onClick={() => setRepeat((r) => !r)} title="Répéter le son">
            ↻
          </button>
          <div className="volume">
            <button
              className={`ghost speed-btn ${showSpeed || speed !== 1 || reverb ? "on" : ""}`}
              onClick={() => {
                setShowSpeed((v) => !v);
                setShowVolume(false);
              }}
              title="Slowed / Spedup"
            >
              {speedLabel}
            </button>
            {showSpeed && (
              <div className="volume-pop speed-pop">
                <div className="speed-presets">
                  {speedPresets.map(([label, v]) => (
                    <button key={label} className={Math.abs(speed - v) < 0.001 ? "chip on" : "chip"} onClick={() => setSpeed(v)}>
                      {label}
                    </button>
                  ))}
                </div>
                <div className="speed-row">
                  <input
                    type="range"
                    min={0.5}
                    max={1.5}
                    step={0.05}
                    value={speed}
                    onChange={(e) => setSpeed(Number(e.target.value))}
                    aria-label="Vitesse"
                  />
                  <span>{speedLabel}</span>
                </div>
                <label className="speed-row reverb">
                  <input type="checkbox" checked={reverb} onChange={(e) => setReverb(e.target.checked)} />
                  Réverbe
                </label>
              </div>
            )}
          </div>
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
                <button className="ghost small" onClick={() => setMuted((m) => !m)} title={muted ? "Remettre le son" : "Couper le son"}>
                  {muted ? "🔇" : "🔊"}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    setVolume(Number(e.target.value));
                    setMuted(false);
                  }}
                  aria-label="Volume"
                />
                <span>{Math.round((muted ? 0 : volume) * 100)}%</span>
              </div>
            )}
          </div>
        </div>
        <audio
          ref={audioRef}
          crossOrigin="anonymous"
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
          onEnded={() => {
            if (repeat && audioRef.current) {
              audioRef.current.currentTime = 0;
              audioRef.current.play();
            } else step(1);
          }}
        />
      </footer>
    </div>
  );
}
