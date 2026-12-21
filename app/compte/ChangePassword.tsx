"use client";

import { useActionState } from "react";
import { changeMyPassword } from "../actions";

export default function ChangePassword() {
  const [result, formAction, pending] = useActionState(changeMyPassword, null);
  return (
    <form className="stack" action={formAction}>
      <input name="current" type="password" placeholder="Mot de passe actuel" autoComplete="current-password" required />
      <input name="next" type="password" placeholder="Nouveau mot de passe" autoComplete="new-password" required />
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "…" : "Changer"}
      </button>
      {result && <p className={result === "ok" ? "msg" : "msg error"}>{result === "ok" ? "Mot de passe changé ✓" : result}</p>}
    </form>
  );
}
