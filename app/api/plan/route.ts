import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import {
  localMinutes,
  notesForDay,
  parsePlanChange,
  PlanRuleError,
  type PlanChange,
} from "@/lib/plan";
import { readDayFrames } from "@/lib/plan-server";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import { appTimeZone, isValidDayKey, localDayKey } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * The menu bar app and film maker's token. Separate from the owner secret on purpose:
 * it opens only this route, so a leak from the Mac exposes the plan and nothing else.
 */
const APP_TOKEN_ENV = "TALLY_APP_TOKEN";

/** How old a queued menu bar action may be: a Mac offline this long has stale ideas about the plan. */
const MAX_QUEUED_ACTION_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When a change happened. The server's clock decides, because a browser's can't be
 * trusted. The one exception is the Mac menu bar app, which holds its own token
 * and may report the real time of an action it queued while offline. Returns null
 * for a reported time that is invalid, in the future or too old.
 */
function changeTime(body: unknown, trusted: boolean, now: Date): Date | null {
  const at =
    trusted && typeof body === "object" && body !== null && "at" in body
      ? body.at
      : undefined;
  if (at === undefined) return now;
  if (typeof at !== "string") return null;
  const reported = new Date(at);
  const age = now.getTime() - reported.getTime();
  return Number.isNaN(age) || age < 0 || age > MAX_QUEUED_ACTION_AGE_MS
    ? null
    : reported;
}

/**
 * Today's blocks, timer and notes for the menu bar app. Owner only: the plan is private.
 * 200 with `{ today, nowIso, nowMinutes, blocks, run, finished, notes }`, blocks and
 * notes ascending by start. 401 otherwise. 503 if storage fails, so the app keeps its
 * last copy. With `?presence=YYYY-MM-DD`, returns that day's `{ frames: [{ minute, present }] }`
 * instead, for the timelapse to drop away time; 404 if the day has none. With
 * `?notesSince=YYYY-MM-DD`, returns `{ since, notes }`: every note on that day or later,
 * for the Mac's case review to mirror.
 */
export async function GET(request: Request): Promise<Response> {
  if (
    !isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV)) &&
    !isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET"))
  ) {
    return jsonError("Unauthorized", 401);
  }
  const now = new Date();
  const today = localDayKey(now);
  const params = new URL(request.url).searchParams;
  const notesSince = params.get("notesSince");
  if (notesSince !== null) {
    if (!isValidDayKey(notesSince)) return jsonError("Invalid day", 400);
    try {
      const { doc } = await defaultPlanStore().read();
      const notes = doc.notes.filter((note) => note.day >= notesSince);
      return Response.json({ since: notesSince, notes }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      console.error("[plan] notes read failed", error);
      return jsonError("The plan could not be read.", 503);
    }
  }
  const presenceDay = params.get("presence");
  if (presenceDay !== null) {
    if (!isValidDayKey(presenceDay)) return jsonError("Invalid day", 400);
    try {
      const frames = await readDayFrames(presenceDay, now, appTimeZone());
      return frames
        ? Response.json(frames, { headers: { "cache-control": "no-store" } })
        : jsonError("No check-ins for that day", 404);
    } catch (error) {
      console.error("[plan] presence read failed", error);
      return jsonError("Check-ins could not be read.", 503);
    }
  }
  try {
    const { doc } = await defaultPlanStore().read();
    const blocks = doc.blocks
      .filter((block) => block.day === today)
      .sort((left, right) => left.start - right.start);
    const finished = Object.fromEntries(
      blocks
        .filter((block) => doc.finished[block.id])
        .map((block) => [block.id, doc.finished[block.id]]),
    );
    return Response.json(
      {
        today,
        nowIso: now.toISOString(),
        nowMinutes: localMinutes(now, appTimeZone()),
        blocks,
        run: doc.run,
        finished,
        notes: notesForDay(doc, today),
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    console.error("[plan] read failed", error);
    return jsonError("The plan could not be read.", 503);
  }
}

/**
 * Applies one change to the owner's plan and returns the saved document.
 *
 * Owner only, checked before the body is read: a browser session from this origin,
 * or the Mac apps' token as a bearer token. Responses: 200 saved, 400 malformed, 401
 * not the owner, 409 refused by a plan rule (the message is safe to show), 503
 * storage failed and nothing was saved.
 */
export async function POST(request: Request): Promise<Response> {
  const bearer = isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV));
  if (!bearer && !isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET"))) {
    return jsonError("Unauthorized", 401);
  }
  let change: PlanChange;
  let at: Date | null;
  try {
    const body: unknown = await request.json();
    change = parsePlanChange(body);
    at = changeTime(body, bearer, new Date());
  } catch {
    return jsonError("Invalid plan change", 400);
  }
  if (!at) return jsonError("Invalid plan change", 400);
  try {
    const doc = await updatePlan(
      defaultPlanStore(),
      change,
      localDayKey(at),
      at.toISOString(),
    );
    return Response.json({ doc }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[plan] save failed", error);
    return jsonError("The plan could not be saved.", 503);
  }
}
