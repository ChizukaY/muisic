import { put } from "@vercel/blob";
import { NextResponse } from "next/server";
import { isLoggedIn } from "@/lib/auth";
import { SONGS_PREFIX } from "@/lib/songs";

// Copie une pochette dans le stockage. Le client enregistre ensuite le lien avec setSongMeta.
// Seules les images du catalogue iTunes sont acceptées
function allowed(url: URL) {
  return url.protocol === "https:" && /(^|\.)mzstatic\.com$/.test(url.hostname);
}

export async function POST(request: Request) {
  if (!(await isLoggedIn())) return NextResponse.json({ error: "Non connecté" }, { status: 401 });
  const { pathname, imageUrl } = (await request.json()) as { pathname?: string; imageUrl?: string };
  if (!pathname?.startsWith(SONGS_PREFIX) || !imageUrl) {
    return NextResponse.json({ error: "Requête invalide" }, { status: 400 });
  }
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return NextResponse.json({ error: "Adresse invalide" }, { status: 400 });
  }
  if (!allowed(url)) return NextResponse.json({ error: "Source non autorisée" }, { status: 400 });

  const img = await fetch(url, { redirect: "error" });
  const type = img.headers.get("content-type") ?? "";
  if (!img.ok || !type.startsWith("image/")) {
    return NextResponse.json({ error: "Image introuvable" }, { status: 400 });
  }
  const data = await img.arrayBuffer();
  if (data.byteLength > 5 * 1024 * 1024) return NextResponse.json({ error: "Image trop lourde" }, { status: 400 });

  const base = pathname.slice(SONGS_PREFIX.length).replace(/\.[^.]+$/, "");
  const blob = await put(`covers/${base}.jpg`, data, {
    access: "public",
    addRandomSuffix: true,
    contentType: type,
    cacheControlMaxAge: 60 * 60 * 24 * 365,
  });
  return NextResponse.json({ cover: blob.url });
}
