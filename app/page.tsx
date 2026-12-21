import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { getSongs } from "@/lib/songs";
import { getUserLibrary } from "@/lib/library";
import Player from "@/components/Player";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await currentUser();
  if (!user) redirect("/login");
  const [songs, library] = await Promise.all([getSongs(), getUserLibrary(user.id)]);
  return (
    <Player
      songs={songs.map((s) => ({ ...s, canEdit: user.isAdmin || s.uploadedBy === user.id }))}
      playlists={library.playlists}
      liked={library.liked}
      user={{ username: user.username, isAdmin: user.isAdmin }}
    />
  );
}
