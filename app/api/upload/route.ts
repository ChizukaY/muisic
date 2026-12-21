import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";
import { isLoggedIn } from "@/lib/auth";
import { SONGS_PREFIX } from "@/lib/songs";

const COVERS_PREFIX = "covers/";

export async function POST(request: Request) {
  const body = (await request.json()) as HandleUploadBody;
  try {
    const json = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!(await isLoggedIn())) throw new Error("Non connecté");
        if (pathname.startsWith(SONGS_PREFIX)) {
          return {
            allowedContentTypes: ["audio/*"],
            maximumSizeInBytes: 200 * 1024 * 1024,
            addRandomSuffix: true,
            cacheControlMaxAge: 60 * 60 * 24 * 365,
          };
        }
        if (pathname.startsWith(COVERS_PREFIX)) {
          return {
            allowedContentTypes: ["image/*"],
            maximumSizeInBytes: 10 * 1024 * 1024,
            addRandomSuffix: true,
            cacheControlMaxAge: 60 * 60 * 24 * 365,
          };
        }
        throw new Error("Chemin invalide");
      },
    });
    return NextResponse.json(json);
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 400 });
  }
}
