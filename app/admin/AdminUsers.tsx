"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createUser, deleteUser, resetPassword } from "../actions";

type Row = { id: number; username: string; isAdmin: boolean; songs: number };

export default function AdminUsers({ users, me }: { users: Row[]; me: number }) {
  const [error, formAction, pending] = useActionState(createUser, null);
  const [busy, start] = useTransition();
  const router = useRouter();
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  useEffect(() => {
    if (error !== "ok") return;
    setName("");
    setPw("");
    router.refresh();
  }, [error, router]);

  function run(fn: () => Promise<void>, done?: string) {
    start(async () => {
      try {
        await fn();
        if (done) alert(done);
        router.refresh();
      } catch (e) {
        alert((e as Error).message || "Échec");
      }
    });
  }

  return (
    <>
      <ul className="users">
        {users.map((u) => (
          <li key={u.id}>
            <div className="who">
              {u.username} {u.isAdmin && "· admin"}
              <small>
                {u.songs} son{u.songs > 1 ? "s" : ""} ajouté{u.songs > 1 ? "s" : ""}
              </small>
            </div>
            <button
              disabled={busy}
              onClick={() => {
                const pw = prompt(`Nouveau mot de passe pour ${u.username} (6 caractères minimum)`);
                if (pw) run(() => resetPassword(u.id, pw), "Mot de passe changé");
              }}
            >
              Mot de passe
            </button>
            {u.id !== me && (
              <button
                className="danger"
                disabled={busy}
                onClick={() => {
                  if (confirm(`Supprimer le compte ${u.username} ? Ses playlists et favoris seront perdus, ses sons restent.`))
                    run(() => deleteUser(u.id));
                }}
              >
                Supprimer
              </button>
            )}
          </li>
        ))}
      </ul>

      <h2>Ajouter un compte</h2>
      <form className="stack" action={formAction}>
        <input name="username" value={name} onChange={(e) => setName(e.target.value)} placeholder="Identifiant (ex. sarah)" autoCapitalize="none" autoComplete="off" required />
        <input name="password" type="text" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Mot de passe (6 caractères minimum)" autoComplete="new-password" required />
        <button className="primary" type="submit" disabled={pending}>
          {pending ? "…" : "Créer le compte"}
        </button>
        {error && <p className={error === "ok" ? "msg" : "msg error"}>{error === "ok" ? "Compte créé ✓" : error}</p>}
      </form>
      <p className="msg" style={{ marginTop: 12 }}>
        Donne l&apos;identifiant et le mot de passe à la personne : elle pourra le changer depuis 👤.
      </p>
    </>
  );
}
