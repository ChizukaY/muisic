"use client";

import { upload } from "@vercel/blob/client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deleteSong, logout, refreshSongs } from "@/app/actions";
import type { Song } from "@/lib/songs";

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

export default function Player({ songs }: { songs: Song[] }) {
  const router = useRouter();
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState("");
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? songs.filter((s) => s.title.toLowerCase().includes(q)) : songs;
  }, [songs, query]);

  const current = songs.find((s) => s.url === currentUrl) ?? null;

  const playSong = useCallback((song: Song) => {
    const audio = audioRef.current;
    if (!audio) return;
    setCurrentUrl(song.url);
    audio.src = song.url;
    audio.play().catch(() => setPlaying(false));
  }, []);

  const step = useCallback(
    (dir: 1 | -1) => {
      const queue = filtered.length ? filtered : songs;
      if (!queue.length) return;
      if (shuffle && queue.length > 1) {
        let next: Song;
        do next = queue[Math.floor(Math.random() * queue.length)];
        while (next.url === currentUrl);
        playSong(next);
        return;
      }
      const i = queue.findIndex((s) => s.url === currentUrl);
      const next = queue[(i + dir + queue.length) % queue.length];
      playSong(next);
    },
    [filtered, songs, shuffle, currentUrl, playSong],
  );

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentUrl) {
      const first = filtered[0] ?? songs[0];
      if (first) playSong(first);
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }, [currentUrl, filtered, songs, playSong]);

  // Contrôles sur l'écran de verrouillage du téléphone
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.metadata = current
      ? new MediaMetadata({
          title: current.title,
          artist: "Muisic",
          artwork: [{ src: "/icon.svg", sizes: "512x512", type: "image/svg+xml" }],
        })
      : null;
    ms.setActionHandler("play", () => audioRef.current?.play());
    ms.setActionHandler("pause", () => audioRef.current?.pause());
    ms.setActionHandler("previoustrack", () => step(-1));
    ms.setActionHandler("nexttrack", () => step(1));
    ms.setActionHandler("seekto", (d) => {
      if (audioRef.current && d.seekTime != null) audioRef.current.currentTime = d.seekTime;
    });
  }, [current, step]);

  async function onFiles(files: FileList | null) {
    if (!files?.length) return;
    const list = Array.from(files);
    setUploads(list.map((f) => ({ name: f.name, progress: 0 })));
    await Promise.all(
      list.map(async (file, idx) => {
        try {
          await upload(`songs/${safeName(file.name)}`, file, {
            access: "public",
            handleUploadUrl: "/api/upload",
            contentType: file.type || "audio/mpeg",
            multipart: file.size > 50 * 1024 * 1024,
            onUploadProgress: ({ percentage }) =>
              setUploads((u) => u.map((x, i) => (i === idx ? { ...x, progress: percentage } : x))),
          });
          setUploads((u) => u.map((x, i) => (i === idx ? { ...x, progress: 100 } : x)));
        } catch (e) {
          setUploads((u) =>
            u.map((x, i) => (i === idx ? { ...x, error: (e as Error).message || "Échec" } : x)),
          );
        }
      }),
    );
    if (fileRef.current) fileRef.current.value = "";
    await refreshSongs();
    router.refresh();
    setTimeout(() => setUploads((u) => u.filter((x) => x.error)), 2500);
  }

  async function onDelete(song: Song) {
    if (!window.confirm(`Supprimer « ${song.title} » ?`)) return;
    if (song.url === currentUrl) {
      audioRef.current?.pause();
      setCurrentUrl(null);
    }
    await deleteSong(song.pathname);
    router.refresh();
  }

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
        <input
          ref={fileRef}
          type="file"
          accept="audio/*"
          multiple
          hidden
          onChange={(e) => onFiles(e.target.files)}
        />
      </header>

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
        placeholder={`Rechercher parmi ${songs.length} son${songs.length > 1 ? "s" : ""}`}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {songs.length === 0 ? (
        <p className="empty">Aucun son pour l'instant. Appuie sur « + Ajouter » pour uploader tes fichiers.</p>
      ) : (
        <ul className="songs">
          {filtered.map((song) => (
            <li key={song.url} className={song.url === currentUrl ? "active" : ""}>
              <button className="song" onClick={() => playSong(song)}>
                <span className="eq">{song.url === currentUrl && playing ? "♪" : "▶"}</span>
                <span className="title">{song.title}</span>
              </button>
              <button className="ghost small" onClick={() => onDelete(song)} title="Supprimer">
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}

      <footer className="player">
        <div className="now">{current ? current.title : "Choisis un son"}</div>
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
        </div>
        <audio
          ref={audioRef}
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
