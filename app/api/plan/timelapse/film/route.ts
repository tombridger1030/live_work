import {
  isBearerAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { isValidDayKey } from "@/lib/time";
import {
  byteRange,
  defaultFilmStore,
  isFilmShape,
  MAX_FILM_BYTES,
} from "@/lib/timelapse-films";

export const dynamic = "force-dynamic";

const APP_TOKEN_ENV = "TALLY_APP_TOKEN";
const noStore = { "cache-control": "private, no-store" };

/**
 * The Mac's finished day film: `PUT ?day=YYYY-MM-DD&shape=16x9|9x16` with the MP4 as
 * the body. App token only. 204 saved, 400 bad day/shape/body, 401 not the Mac,
 * 413 over the size cap.
 */
export async function PUT(request: Request): Promise<Response> {
  if (!isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV)))
    return jsonError("Unauthorized", 401);
  const params = new URL(request.url).searchParams;
  const day = params.get("day");
  const shape = params.get("shape");
  if (!day || !isValidDayKey(day) || !isFilmShape(shape))
    return jsonError("Invalid day or shape", 400);
  const film = Buffer.from(await request.arrayBuffer());
  if (film.length === 0) return jsonError("No film", 400);
  if (film.length > MAX_FILM_BYTES) return jsonError("Film too large", 413);
  try {
    await defaultFilmStore().save(day, shape, film);
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("[film] couldn't save", error);
    return jsonError("Couldn't save the film.", 503);
  }
}

/**
 * Owner only. No `day`: `{ days }`, every day with a film, newest first. With
 * `?day=…&shape=…`: the MP4, honoring Range so phones can play it, and
 * `&download=1` to save it as a file. 401 anyone else, 404 no such film.
 */
export async function GET(request: Request): Promise<Response> {
  if (!isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET")))
    return jsonError("Unauthorized", 401);
  const params = new URL(request.url).searchParams;
  const day = params.get("day");
  try {
    const store = defaultFilmStore();
    if (day === null)
      return Response.json({ days: await store.days() }, { headers: noStore });
    const shape = params.get("shape") ?? "16x9";
    if (!isValidDayKey(day) || !isFilmShape(shape))
      return jsonError("Invalid day or shape", 400);
    const film = await store.read(day, shape);
    if (!film) return jsonError("No film for that day", 404);
    const headers: Record<string, string> = {
      ...noStore,
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
    };
    if (params.get("download") === "1")
      headers["content-disposition"] =
        `attachment; filename="tally-${day}-${shape}.mp4"`;
    const rangeHeader = request.headers.get("range");
    const range = byteRange(rangeHeader, film.length);
    if (!range)
      return new Response(null, {
        status: 416,
        headers: { ...headers, "content-range": `bytes */${film.length}` },
      });
    const body = new Uint8Array(film.subarray(range.start, range.end + 1));
    headers["content-length"] = String(body.length);
    if (!rangeHeader) return new Response(body, { status: 200, headers });
    headers["content-range"] =
      `bytes ${range.start}-${range.end}/${film.length}`;
    return new Response(body, { status: 206, headers });
  } catch (error) {
    console.error("[film] read failed", error);
    return jsonError("Couldn't read the film.", 503);
  }
}
