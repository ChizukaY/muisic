import { createHash, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

export const AUTH_COOKIE = "muisic_auth";

function expectedToken(): string {
  const password = process.env.APP_PASSWORD;
  if (!password) throw new Error("APP_PASSWORD n'est pas défini");
  return createHash("sha256").update(`muisic:${password}`).digest("hex");
}

export function tokenForPassword(password: string): string | null {
  const given = createHash("sha256").update(`muisic:${password}`).digest("hex");
  const expected = expectedToken();
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected)) ? given : null;
}

export async function isLoggedIn(): Promise<boolean> {
  const value = (await cookies()).get(AUTH_COOKIE)?.value;
  if (!value) return false;
  const expected = expectedToken();
  return value.length === expected.length && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
