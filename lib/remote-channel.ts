import type { MqttClient } from "mqtt";
import type { RemoteKey } from "@/lib/remote-key";

// Liaison directe entre les appareils (téléphone, PC) sans passer par Vercel : le site n'a pas de serveur
// permanent, et interroger Vercel en boucle viderait le quota gratuit. Les messages transitent par des relais
// MQTT publics, chiffrés de bout en bout (AES-GCM). On utilise deux relais à la fois : si l'un tombe, l'autre suffit.
const RELAYS = (process.env.NEXT_PUBLIC_REMOTE_RELAYS || "wss://broker.emqx.io:8084/mqtt,wss://broker.hivemq.com:8884/mqtt").split(",");

export type Envelope<T> = { from: string; n: number; body: T };

export type Channel<T> = {
  /** Envoie un message et renvoie son numéro */
  send(body: T): number;
  connected(): boolean;
  /** Relance tout de suite les connexions perdues (retour sur la page) */
  wake(): void;
  close(): void;
};

export async function openChannel<T>(
  { room, key }: RemoteKey,
  self: string,
  onMessage: (m: Envelope<T>) => void,
  onConnect: () => void,
): Promise<Channel<T>> {
  const { default: mqtt } = await import("mqtt");
  const aes = await crypto.subtle.importKey("raw", Uint8Array.from(atob(key), (c) => c.charCodeAt(0)), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const topic = `mewzic/${room}`;
  // Numéros croissants par appareil : écarte les doublons (deux relais) et les anciens messages rejoués
  const lastFrom = new Map<string, number>();
  let n = 0;
  let sending: Promise<unknown> = Promise.resolve();
  let receiving: Promise<unknown> = Promise.resolve();

  async function receive(data: Uint8Array) {
    try {
      const iv = data.slice(0, 12);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aes, data.slice(12));
      const m = JSON.parse(new TextDecoder().decode(plain)) as Envelope<T>;
      if (m.from === self || m.n <= (lastFrom.get(m.from) ?? 0)) return;
      lastFrom.set(m.from, m.n);
      onMessage(m);
    } catch {
      // message étranger ou abîmé
    }
  }

  const clients: MqttClient[] = RELAYS.map((url) => {
    const client = mqtt.connect(url, {
      clientId: `mewzic-${crypto.randomUUID().slice(0, 13)}`,
      clean: true,
      keepalive: 50,
      reconnectPeriod: 4000,
      queueQoSZero: false, // une commande ne doit pas partir en retard
    });
    client.on("connect", () => client.subscribe(topic, (err) => !err && onConnect()));
    client.on("message", (_t, data) => {
      receiving = receiving.then(() => receive(new Uint8Array(data)));
    });
    client.on("error", () => {}); // la reconnexion est automatique
    return client;
  });

  return {
    send(body) {
      n = Math.max(Date.now(), n + 1);
      const text = JSON.stringify({ from: self, n, body } satisfies Envelope<T>);
      sending = sending
        .then(async () => {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, new TextEncoder().encode(text)));
          const out = new Uint8Array(12 + sealed.length);
          out.set(iv);
          out.set(sealed, 12);
          for (const c of clients) if (c.connected) c.publish(topic, out as Buffer);
        })
        .catch(() => {});
      return n;
    },
    connected: () => clients.some((c) => c.connected),
    wake() {
      for (const c of clients) if (!c.connected) c.reconnect();
    },
    close() {
      for (const c of clients) c.end(true);
    },
  };
}
