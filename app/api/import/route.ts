import { put } from "@vercel/blob";
import { NextResponse } from "next/server";
import { isLoggedIn } from "@/lib/auth";
import { SONGS_PREFIX } from "@/lib/songs";

export const maxDuration = 60;

const MAX = 150 * 1024 * 1024;
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|webm|weba)$/i;

// Transforme les liens de partage courants en liens de téléchargement direct
function directUrl(raw: URL): URL {
  const u = new URL(raw);
  const drive = u.hostname === "drive.google.com" && u.pathname.match(/\/file\/d\/([^/]+)/);
  if (drive) return new URL(`https://drive.usercontent.google.com/download?id=${drive[1]}&export=download&confirm=t`);
  if (u.hostname === "drive.google.com" && u.searchParams.get("id")) {
    return new URL(`https://drive.usercontent.google.com/download?id=${u.searchParams.get("id")}&export=download&confirm=t`);
  }
  if (/(^|\.)dropbox\.com$/.test(u.hostname)) {
    u.searchParams.delete("dl");
    u.searchParams.set("dl", "1");
  }
  return u;
}

function isPrivateHost(host: string) {
  return (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith("[")
  );
}

function fileName(res: Response, url: URL): string {
  const cd = res.headers.get("content-disposition") ?? "";
  const star = cd.match(/filename\*=(?:UTF-8'')?([^;]+)/i);
  const plain = cd.match(/filename="?([^";]+)"?/i);
  let name = star ? decodeURIComponent(star[1].trim()) : plain ? plain[1].trim() : "";
  if (!name) name = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "");
  name = name.normalize("NFC").replace(/[\\/#?%]/g, "_").slice(0, 150) || "son";
  return name;
}

export async function POST(request: Request) {
  if (!(await isLoggedIn())) return NextResponse.json({ error: "Non connecté" }, { status: 401 });
  const { url: raw } = (await request.json()) as { url?: string };
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return NextResponse.json({ error: "Ce n'est pas un lien valide." }, { status: 400 });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return NextResponse.json({ error: "Seuls les liens http(s) sont acceptés." }, { status: 400 });
  }
  if (isPrivateHost(url.hostname)) return NextResponse.json({ error: "Adresse non autorisée." }, { status: 400 });
  if (/(^|\.)(youtube\.com|youtu\.be|soundcloud\.com|spotify\.com|deezer\.com|music\.apple\.com)$/.test(url.hostname)) {
    return NextResponse.json(
      {
        error:
          "Les liens YouTube, SoundCloud, Spotify ou Deezer ne marchent pas : ces sites bloquent le téléchargement depuis un serveur. Utilise un lien direct vers ton fichier audio (Google Drive, Dropbox, ou un lien qui finit par .mp3).",
      },
      { status: 400 },
    );
  }

  const target = directUrl(url);
  let res: Response;
  try {
    res = await fetch(target, { redirect: "follow", headers: { "user-agent": "Mozilla/5.0 Mewzic" } });
  } catch {
    return NextResponse.json({ error: "Impossible de joindre ce lien." }, { status: 400 });
  }
  if (!res.ok || !res.body) return NextResponse.json({ error: `Le lien a répondu ${res.status}.` }, { status: 400 });
  const finalHost = new URL(res.url || target.toString()).hostname;
  if (isPrivateHost(finalHost)) return NextResponse.json({ error: "Adresse non autorisée." }, { status: 400 });

  const name = fileName(res, new URL(res.url || target.toString()));
  let type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("audio/")) {
    if (!AUDIO_EXT.test(name)) {
      return NextResponse.json(
        { error: "Ce lien ne mène pas à un fichier audio (c'est sûrement une page web). Il faut un lien direct vers le fichier." },
        { status: 400 },
      );
    }
    const ext = name.split(".").pop()!.toLowerCase();
    type = ext === "mp3" ? "audio/mpeg" : ext === "m4a" || ext === "aac" ? "audio/mp4" : `audio/${ext}`;
  }
  const size = Number(res.headers.get("content-length") ?? 0);
  if (size > MAX) return NextResponse.json({ error: "Fichier trop lourd (150 Mo max)." }, { status: 400 });

  const blob = await put(`${SONGS_PREFIX}${AUDIO_EXT.test(name) ? name : `${name}.mp3`}`, res.body, {
    access: "public",
    addRandomSuffix: true,
    contentType: type,
    cacheControlMaxAge: 60 * 60 * 24 * 365,
    multipart: true,
  });
  return NextResponse.json({ pathname: blob.pathname, url: blob.url });
}
