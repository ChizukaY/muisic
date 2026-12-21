"use server";

import { del } from "@vercel/blob";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { updateTag } from "next/cache";
import { AUTH_COOKIE, isLoggedIn, tokenForPassword } from "@/lib/auth";
import { SONGS_PREFIX, SONGS_TAG } from "@/lib/songs";

export async function login(_prev: string | null, formData: FormData): Promise<string | null> {
  const password = String(formData.get("password") ?? "");
  const token = tokenForPassword(password);
  if (!token) return "Mot de passe incorrect";
  (await cookies()).set(AUTH_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
  redirect("/");
}

export async function logout() {
  (await cookies()).delete(AUTH_COOKIE);
  redirect("/login");
}

export async function refreshSongs() {
  if (!(await isLoggedIn())) throw new Error("Non connecté");
  updateTag(SONGS_TAG);
}

export async function deleteSong(pathname: string) {
  if (!(await isLoggedIn())) throw new Error("Non connecté");
  if (!pathname.startsWith(SONGS_PREFIX)) throw new Error("Fichier invalide");
  await del(pathname);
  updateTag(SONGS_TAG);
}
