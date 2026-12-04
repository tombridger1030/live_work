import { MAX_DIGEST_BYTES, parseActivityDigest, type DayActivityDigest } from "@/lib/activity-digest";
import { defaultActivityDigestStore } from "@/lib/activity-digest-store";
import { isBearerAuthorized, isOwnerReadAuthorized, jsonError } from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { isValidDayKey, localDayKey, shiftDay } from "@/lib/time";

export const dynamic = "force-dynamic";

const APP_TOKEN_ENV = "TALLY_APP_TOKEN";
const noStore = { "cache-control": "no-store" };

/**
 * The Mac's daily activity digest (see lib/activity-digest.ts). App token only:
 * the owner's browser session can read a digest but never write one. Responses:
 * 200 `{ ok: true }`, 400 off-contract, a raw URL, or a day not yet begun, 401
 * not the Mac, 413 over 16 KB, 503 storage failed.
 */
export async function PUT(request: Request): Promise<Response> {
  if (!isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV))) return jsonError("Unauthorized", 401);
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_DIGEST_BYTES) return jsonError("Digest is too large", 413);
  let digest: DayActivityDigest;
  try {
    digest = parseActivityDigest(JSON.parse(text));
  } catch {
    return jsonError("Invalid digest", 400);
  }
  // A day ahead of the server's allows for the Mac and server disagreeing on midnight.
  if (digest.day > shiftDay(localDayKey(new Date()), 1)) return jsonError("Invalid digest", 400);
  try {
    await defaultActivityDigestStore().write(digest);
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    console.error("[activity] digest write failed", error);
    return jsonError("The digest could not be saved.", 503);
  }
}

/** `?day=YYYY-MM-DD`: 200 `{ digest }`, 404 none synced, 400 bad day, 401 neither the owner nor the Mac. */
export async function GET(request: Request): Promise<Response> {
  if (!isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV)) && !isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET"))) {
    return jsonError("Unauthorized", 401);
  }
  const day = new URL(request.url).searchParams.get("day");
  if (!day || !isValidDayKey(day)) return jsonError("Invalid day", 400);
  try {
    const digest = await defaultActivityDigestStore().read(day);
    return digest ? Response.json({ digest }, { headers: noStore }) : jsonError("No digest for that day", 404);
  } catch (error) {
    console.error("[activity] digest read failed", error);
    return jsonError("The digest could not be read.", 503);
  }
}
