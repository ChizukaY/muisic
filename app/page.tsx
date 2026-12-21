import { redirect } from "next/navigation";
import { isLoggedIn } from "@/lib/auth";
import { getSongs } from "@/lib/songs";
import Player from "@/components/Player";

export const dynamic = "force-dynamic";

export default async function Home() {
  if (!(await isLoggedIn())) redirect("/login");
  const songs = await getSongs();
  return <Player songs={songs} />;
}
