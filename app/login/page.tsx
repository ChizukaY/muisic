"use client";

import { useActionState } from "react";
import { login } from "../actions";

export default function LoginPage() {
  const [error, formAction, pending] = useActionState(login, null);
  return (
    <main className="login">
      <img className="logo" src="/icon-192.png" alt="" />
      <h1>Mewzic</h1>
      <form action={formAction}>
        <input
          type="password"
          name="password"
          placeholder="Mot de passe"
          autoComplete="current-password"
          autoFocus
          required
        />
        <button type="submit" disabled={pending}>
          {pending ? "…" : "Entrer"}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </main>
  );
}
