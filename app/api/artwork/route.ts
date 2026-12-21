import { NextResponse } from "next/server";
import { isLoggedIn } from "@/lib/auth";

export type ArtworkResult = { title: string; artist: string; album: string; thumb: string; image: string };

type ItunesItem = {
  trackName?: string;
  collectionName?: string;
  artistName?: string;
  artworkUrl100?: string;
};

// Recherche de pochettes dans le catalogue iTunes
export async function GET(request: Request) {
  if (!(await isLoggedIn())) return NextResponse.json({ error: "Non connecté" }, { status: 401 });
  const q = new URL(request.url).searchParams.get("q")?.trim().slice(0, 200);
  if (!q) return NextResponse.json({ results: [] });

  const seen = new Set<string>();
  const results: ArtworkResult[] = [];
  for (const entity of ["song", "album"]) {
    const url = `https://itunes.apple.com/search?${new URLSearchParams({ term: q, entity, limit: "12", country: "FR" })}`;
    const res = await fetch(url, { next: { revalidate: 86400 } }).catch(() => null);
    if (!res?.ok) continue;
    const data = (await res.json()) as { results?: ItunesItem[] };
    for (const it of data.results ?? []) {
      if (!it.artworkUrl100) continue;
      const image = it.artworkUrl100.replace(/\/\d+x\d+bb\./, "/600x600bb.");
      if (seen.has(image)) continue;
      seen.add(image);
      results.push({
        title: it.trackName ?? it.collectionName ?? "",
        artist: it.artistName ?? "",
        album: it.collectionName ?? "",
        thumb: it.artworkUrl100,
        image,
      });
    }
  }
  return NextResponse.json({ results: results.slice(0, 18) });
}
