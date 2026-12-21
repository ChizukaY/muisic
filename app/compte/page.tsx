import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import ChangePassword from "./ChangePassword";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const user = await currentUser();
  if (!user) redirect("/login");
  return (
    <main className="page">
      <a className="back" href="/">← Retour</a>
      <h1>Mon compte</h1>
      <p className="msg">Connecté en tant que <strong>{user.username}</strong>{user.isAdmin && " (admin)"}.</p>
      <h2>Changer de mot de passe</h2>
      <ChangePassword />
    </main>
  );
}
