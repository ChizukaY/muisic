import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { cache } from "react";
import { db } from "./db";
import { hashPassword, verifyPassword } from "./password";

export const AUTH_COOKIE = "muisic_session";
const SESSION_DAYS = 365;

export type User = { id: number; username: string; isAdmin: boolean };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function cleanUsername(name: string): string {
  return name.trim().toLowerCase().slice(0, 40);
}

export async function checkCredentials(username: string, password: string): Promise<User | null> {
  const sql = await db();
  const [row] = await sql<{ id: number; username: string; password_hash: string; is_admin: boolean }[]>`
    select id, username, password_hash, is_admin from users where username = ${cleanUsername(username)}`;
  // Hachage factice si le compte n'existe pas, pour ne pas révéler les noms valides par le temps de réponse
  const ok = await verifyPassword(password, row?.password_hash ?? (await hashPassword("x")));
  return row && ok ? { id: row.id, username: row.username, isAdmin: row.is_admin } : null;
}

export async function createSession(userId: number): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const sql = await db();
  await sql`delete from sessions where expires_at < now()`;
  await sql`insert into sessions (token_hash, user_id, expires_at)
            values (${sha(token)}, ${userId}, now() + ${`${SESSION_DAYS} days`}::interval)`;
  (await cookies()).set(AUTH_COOKIE, token, {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * SESSION_DAYS,
  });
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(AUTH_COOKIE)?.value;
  if (token) {
    const sql = await db();
    await sql`delete from sessions where token_hash = ${sha(token)}`;
  }
  jar.delete(AUTH_COOKIE);
}

/** L'utilisateur connecté, ou null. Mis en cache pendant une requête. */
export const currentUser = cache(async (): Promise<User | null> => {
  const token = (await cookies()).get(AUTH_COOKIE)?.value;
  if (!token) return null;
  const sql = await db();
  const [row] = await sql<{ id: number; username: string; is_admin: boolean }[]>`
    select u.id, u.username, u.is_admin from sessions s join users u on u.id = s.user_id
    where s.token_hash = ${sha(token)} and s.expires_at > now()`;
  return row ? { id: row.id, username: row.username, isAdmin: row.is_admin } : null;
});

export async function isLoggedIn(): Promise<boolean> {
  return (await currentUser()) !== null;
}

export async function requireUser(): Promise<User> {
  const user = await currentUser();
  if (!user) throw new Error("Non connecté");
  return user;
}

export async function requireAdmin(): Promise<User> {
  const user = await requireUser();
  if (!user.isAdmin) throw new Error("Réservé à l'administrateur");
  return user;
}
