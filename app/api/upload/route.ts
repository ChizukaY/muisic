import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { saveStream, urlFor } from "@/lib/media";
import { titleFromPathname } from "@/lib/songs";

const LIMITS = {
  songs: { type: /^(audio\/|video\/mp4$|application\/ogg$)/, max: 200 * 1024 * 1024 },
  covers: { type: /^image\//, max: 10 * 1024 * 1024 },
} as const;

// Upload d'un fichier : POST /api/upload?folder=songs&name=mon-son.mp3 avec le fichier brut en corps
export async function POST(request: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Non connecté" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const folder = params.get("folder");
  const name = params.get("name") ?? "";
  if (folder !== "songs" && folder !== "covers") return NextResponse.json({ error: "Dossier invalide" }, { status: 400 });
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!LIMITS[folder].type.test(type)) return NextResponse.json({ error: "Type de fichier refusé" }, { status: 400 });
  if (Number(request.headers.get("content-length") ?? 0) > LIMITS[folder].max) {
    return NextResponse.json({ error: "Fichier trop lourd" }, { status: 413 });
  }
  if (!request.body) return NextResponse.json({ error: "Fichier vide" }, { status: 400 });

  try {
    const { pathname, size } = await saveStream(folder, name, request.body, LIMITS[folder].max);
    if (folder === "songs") {
      const sql = await db();
      await sql`insert into songs (pathname, title, size, uploaded_by)
                values (${pathname}, ${titleFromPathname(pathname)}, ${size}, ${user.id})`;
    }
    return NextResponse.json({ pathname, url: urlFor(pathname) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message || "Échec" }, { status: 400 });
  }
}
