import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import AdminUsers from "./AdminUsers";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const user = await currentUser();
  if (!user) redirect("/login");
  if (!user.isAdmin) redirect("/");
  const sql = await db();
  const users = await sql<{ id: number; username: string; is_admin: boolean; songs: number; created_at: Date }[]>`
    select u.id, u.username, u.is_admin, u.created_at, (select count(*)::int from songs s where s.uploaded_by = u.id) as songs
    from users u order by u.is_admin desc, u.username`;
  return (
    <main className="page">
      <a className="back" href="/">← Retour</a>
      <h1>Comptes</h1>
      <AdminUsers
        me={user.id}
        users={users.map((u) => ({ id: u.id, username: u.username, isAdmin: u.is_admin, songs: u.songs }))}
      />
    </main>
  );
}
