import { createHmac, randomBytes } from "node:crypto";
import { readLibraryFresh, updateLibrary } from "@/lib/library";

// Salon et clé de chiffrement de la télécommande, identiques sur tous les appareils connectés au site.
export type RemoteKey = { room: string; key: string };

// Les messages passent par un relais public : la clé doit venir d'un secret impossible à deviner,
// jamais du seul mot de passe, sinon on pourrait le retrouver par essais à partir d'un message capté.
async function serverSecret(): Promise<string> {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN;
  const saved = (await readLibraryFresh()).remoteSecret;
  if (saved) return saved;
  let secret = randomBytes(32).toString("hex");
  await updateLibrary((lib) => {
    secret = lib.remoteSecret ??= secret;
  });
  return secret;
}

export async function deriveRemoteKey(): Promise<RemoteKey> {
  const secret = await serverSecret();
  // Changer le mot de passe du site change aussi la clé
  const derive = (use: string) => createHmac("sha256", secret).update(`mewzic:${use}:${process.env.APP_PASSWORD}`).digest();
  return { room: derive("room").toString("hex").slice(0, 32), key: derive("key").toString("base64") };
}
