"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getRemoteKey } from "@/app/actions";
import { openChannel, type Channel } from "@/lib/remote-channel";

/** Ce que joue un appareil, tel qu'il l'annonce aux autres */
export type PlayerState = {
  song: { pathname: string; title: string; artist: string | null } | null;
  playing: boolean;
  time: number;
  duration: number;
  shuffle: boolean;
  repeat: boolean;
  volume: number;
  muted: boolean;
  speed: number;
  reverb: boolean;
  bassOn: boolean;
  bassDb: number;
  mix: boolean; // mix auto entre les sons
  mixLen: number; // durée du mélange, en secondes
  loopA: number | null;
  loopB: number | null;
  upNext: string[];
  rest: string[]; // la suite de la liste, pour l'écran « File »
  blocked: boolean; // le navigateur refuse de lancer le son sans un clic sur place
};

export type Settings = Pick<
  PlayerState,
  "shuffle" | "repeat" | "volume" | "muted" | "speed" | "reverb" | "bassOn" | "bassDb" | "mix" | "mixLen" | "upNext"
>;

export type Command =
  | { do: "song"; pathname: string; list?: string[] }
  | { do: "play" | "pause" | "loopStart" | "loopEnd" | "loopClear" }
  | { do: "step"; dir: 1 | -1 }
  | { do: "seek"; t: number }
  | { do: "loopQuick"; sec: number }
  | { do: "set"; settings: Partial<Settings> };

export type Device = {
  id: string;
  name: string;
  kind: "pc" | "phone";
  /** Change à chaque ouverture de la page : une vieille commande captée ne peut pas être rejouée */
  session: string;
  state: PlayerState;
  /** Dernière commande exécutée, par appareil qui l'a envoyée */
  ack: Record<string, number>;
};

type Message =
  | { type: "hello"; watch: string | null }
  | { type: "state"; device: Omit<Device, "id"> }
  | { type: "command"; to: string; session: string; command: Command }
  | { type: "bye" };

export type SeenDevice = Device & { at: number };

const HELLO_EVERY = 20_000;
const LOST_AFTER = 50_000;
const ACK_TIMEOUT = 4000;

function describeSelf(): { name: string; kind: "pc" | "phone" } {
  const ua = navigator.userAgent;
  if ("__TAURI__" in window) return { name: "PC (app Mewzic)", kind: "pc" };
  if (/iPhone/.test(ua)) return { name: "iPhone", kind: "phone" };
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return { name: "iPad", kind: "phone" };
  if (/Android/.test(ua)) return { name: "Téléphone Android", kind: "phone" };
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "navigateur";
  return { name: `PC (${browser})`, kind: "pc" };
}

/**
 * Télécommande : chaque page ouverte annonce ce qu'elle joue et peut en piloter une autre.
 * `snapshot` décrit ce que joue cet appareil, `execute` applique une commande reçue.
 */
export function useRemote(snapshot: () => PlayerState, execute: (c: Command) => void, onLost: (name: string) => void) {
  const [devices, setDevices] = useState<Record<string, SeenDevice>>({});
  const [targetId, setTargetId] = useState<string | null>(null);

  const channel = useRef<Channel<Message> | null>(null);
  const latest = useRef({ snapshot, execute, onLost });
  latest.current = { snapshot, execute, onLost };
  const devicesRef = useRef(devices);
  const target = useRef<string | null>(null);
  const watchedUntil = useRef(0);
  const lastSent = useRef(0);
  const lastThrottled = useRef(0);
  const delayed = useRef<{ slider: string | null; deliver: () => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const announce = useRef<() => void>(() => {});

  const updateDevices = useCallback((fn: (d: Record<string, SeenDevice>) => Record<string, SeenDevice>) => {
    devicesRef.current = fn(devicesRef.current);
    setDevices(devicesRef.current);
  }, []);

  const select = useCallback((id: string | null) => {
    target.current = id;
    lastSent.current = 0;
    clearTimeout(ackTimer.current);
    clearTimeout(delayed.current?.timer);
    delayed.current = null;
    setTargetId(id);
    channel.current?.send({ type: "hello", watch: id });
  }, []);

  const lose = useCallback(
    (id: string) => {
      const name = devicesRef.current[id]?.name;
      updateDevices(({ [id]: _gone, ...rest }) => rest);
      if (target.current !== id) return;
      select(null);
      latest.current.onLost(name ?? "L'autre appareil");
    },
    [select, updateDevices],
  );

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Un identifiant par onglet, conservé si la page est rechargée
    let self = sessionStorage.getItem("muisic-device");
    if (!self) sessionStorage.setItem("muisic-device", (self = crypto.randomUUID()));
    const session = crypto.randomUUID();
    const ack: Record<string, number> = {};
    const me = describeSelf();

    announce.current = () => {
      if (timer) return;
      // Plusieurs changements d'affilée partent en un seul message
      timer = setTimeout(() => {
        timer = undefined;
        channel.current?.send({ type: "state", device: { ...me, session, state: latest.current.snapshot(), ack: { ...ack } } });
      }, 120);
    };
    const hello = () => channel.current?.send({ type: "hello", watch: target.current });

    getRemoteKey()
      .then((key) =>
        openChannel<Message>(
          key,
          self,
          ({ from, n, body }) => {
            if (body.type === "hello") {
              if (body.watch === self) watchedUntil.current = Date.now() + LOST_AFTER;
              announce.current();
            } else if (body.type === "command") {
              if (body.to !== self || body.session !== session) return;
              ack[from] = n;
              watchedUntil.current = Date.now() + LOST_AFTER;
              latest.current.execute(body.command);
              announce.current();
            } else if (body.type === "state") {
              const device = body.device;
              if (from === target.current) {
                // État envoyé avant que notre dernière commande soit appliquée : l'afficher ferait sauter les curseurs
                const sameSession = devicesRef.current[from]?.session === device.session;
                if (sameSession && lastSent.current && (device.ack[self] ?? 0) < lastSent.current) return;
                clearTimeout(ackTimer.current);
              }
              updateDevices((d) => ({ ...d, [from]: { ...device, id: from, at: Date.now() } }));
            } else if (body.type === "bye") {
              if (from !== target.current) return lose(from);
              // Peut-être une simple page rechargée : on lui laisse le temps de revenir
              clearTimeout(ackTimer.current);
              ackTimer.current = setTimeout(() => lose(from), ACK_TIMEOUT);
            }
          },
          () => {
            hello();
            announce.current();
          },
        ),
      )
      .then((c) => {
        if (closed) c.close();
        else channel.current = c;
      })
      .catch(() => {}); // sans télécommande, le lecteur marche normalement

    const beat = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (target.current) hello();
      for (const d of Object.values(devicesRef.current)) {
        // Seul l'appareil piloté est interrogé en continu
        if (d.id === target.current && Date.now() - d.at > LOST_AFTER) lose(d.id);
      }
    }, HELLO_EVERY);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      // Au retour sur la page, l'autre appareil a tout le temps de répondre avant d'être jugé perdu
      updateDevices((d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, k === target.current ? { ...v, at: Date.now() } : v])));
      channel.current?.wake();
      hello();
    };
    const onLeave = (e: PageTransitionEvent) => {
      if (!e.persisted) channel.current?.send({ type: "bye" });
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", onLeave);
    return () => {
      closed = true;
      clearInterval(beat);
      clearTimeout(timer);
      clearTimeout(ackTimer.current);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pagehide", onLeave);
      channel.current?.close();
      channel.current = null;
    };
  }, [lose, updateDevices]);

  /** À appeler quand la lecture change ici : prévient l'appareil qui nous pilote */
  const changed = useCallback(() => {
    if (Date.now() < watchedUntil.current) announce.current();
  }, []);

  /** Envoie une commande ; `patch` s'affiche tout de suite, sans attendre la réponse */
  const command = useCallback(
    (c: Command, patch: Partial<PlayerState> = {}) => {
      const device = target.current ? devicesRef.current[target.current] : undefined;
      if (!device || !channel.current) return;
      const deliver = () => {
        lastThrottled.current = Date.now();
        lastSent.current = channel.current?.send({ type: "command", to: device.id, session: device.session, command: c }) ?? 0;
        clearTimeout(ackTimer.current);
        ackTimer.current = setTimeout(() => lose(device.id), ACK_TIMEOUT);
      };
      // Curseur qu'on fait glisser : on n'envoie qu'une position toutes les 150 ms, la dernière comprise
      const slider = c.do === "seek" ? "seek" : c.do === "set" ? Object.keys(c.settings).join() : null;
      if (delayed.current && delayed.current.slider !== slider) {
        clearTimeout(delayed.current.timer);
        delayed.current.deliver();
        delayed.current = null;
      }
      if (delayed.current) clearTimeout(delayed.current.timer);
      const wait = slider ? lastThrottled.current + 150 - Date.now() : 0;
      if (wait > 0) {
        lastSent.current = Infinity; // ignore les états reçus d'ici l'envoi
        const timer = setTimeout(() => {
          delayed.current = null;
          deliver();
        }, wait);
        delayed.current = { slider, deliver, timer };
      } else {
        delayed.current = null;
        deliver();
      }
      const now = Date.now();
      const elapsed = device.state.playing ? ((now - device.at) / 1000) * device.state.speed : 0;
      updateDevices((d) => ({ ...d, [device.id]: { ...device, at: now, state: { ...device.state, time: device.state.time + elapsed, ...patch } } }));
    },
    [lose, updateDevices],
  );

  /** Cherche les appareils ouverts ; ceux qui ne répondent pas disparaissent de la liste */
  const discover = useCallback(() => {
    const asked = Date.now();
    channel.current?.wake();
    channel.current?.send({ type: "hello", watch: target.current });
    setTimeout(() => {
      updateDevices((d) => Object.fromEntries(Object.entries(d).filter(([id, v]) => id === target.current || v.at >= asked)));
    }, 3000);
  }, [updateDevices]);

  return { devices: Object.values(devices), target: targetId ? (devices[targetId] ?? null) : null, select, command, changed, discover };
}
