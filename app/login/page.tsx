"use client";

import { useActionState, useState } from "react";
import { login } from "../actions";

export default function LoginPage() {
  const [error, formAction, pending] = useActionState(login, null);
  // Contrôlé, pour garder l'identifiant après un mot de passe incorrect
  const [username, setUsername] = useState("");
  return (
    <main className="login">
      <h1>Muisic</h1>
      <form action={formAction}>
        <input
          type="text"
          name="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Identifiant"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          autoFocus
          required
        />
        <input type="password" name="password" placeholder="Mot de passe" autoComplete="current-password" required />
        <button type="submit" disabled={pending}>
          {pending ? "…" : "Entrer"}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </main>
  );
}
