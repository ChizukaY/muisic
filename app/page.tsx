import { redirect } from "next/navigation";
import { isLoggedIn } from "@/lib/auth";
import { getSongs } from "@/lib/songs";
import { getLibrary } from "@/lib/library";
import Player from "@/components/Player";

export const dynamic = "force-dynamic";

export default async function Home() {
  if (!(await isLoggedIn())) redirect("/login");
  const [files, library] = await Promise.all([getSongs(), getLibrary()]);
  const songs = files
    .map((s) => {
      const meta = library.songs[s.pathname] ?? {};
      return { ...s, title: meta.title || s.title, artist: meta.artist ?? null, cover: meta.cover ?? null };
    })
    .sort((a, b) => a.title.localeCompare(b.title, "fr"));
  return <Player
      songs={songs}
      playlists={library.playlists}
      liked={library.liked ?? []}
      stats={library.stats ?? {}}
      history={library.history ?? []}
    />;
}
