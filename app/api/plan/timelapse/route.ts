import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import {
  localMinutes,
  PLAN_DAY_START,
  PlanRuleError,
  timelapseStatus,
  type PlanDoc,
} from "@/lib/plan";
import { readDayFrames } from "@/lib/plan-server";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import { appTimeZone, localDayKey } from "@/lib/time";

export const dynamic = "force-dynamic";

const APP_TOKEN_ENV = "TALLY_APP_TOKEN";

function respond(status: ReturnType<typeof timelapseStatus>): Response {
  const startedMinutes = status.startedAt
    ? localMinutes(new Date(status.startedAt), appTimeZone())
    : null;
  return Response.json(
    { ...status, startedMinutes },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * Starts the day's run if nothing has yet today and a check-in from the morning on
 * has seen the owner. Only the Mac's polling calls this, and it stops reading check-ins
 * once a run exists. A failed read means "not yet": the next poll asks again.
 */
async function startOnFirstCheckIn(doc: PlanDoc, now: Date): Promise<PlanDoc> {
  const today = localDayKey(now);
  if (
    doc.timelapse?.day === today ||
    localMinutes(now, appTimeZone()) < PLAN_DAY_START
  )
    return doc;
  try {
    const checkIns = await readDayFrames(today, now, appTimeZone());
    const seen = checkIns?.frames.some(
      (frame) => frame.present && frame.minute >= PLAN_DAY_START,
    );
    if (!seen) return doc;
    return await updatePlan(
      defaultPlanStore(),
      { op: "timelapse", action: "auto" },
      today,
      now.toISOString(),
    );
  } catch (error) {
    console.error("[timelapse] couldn't check for the first check-in", error);
    return doc;
  }
}

/**
 * Whether the day's timelapse is recording. Read by the control at the top of Tally
 * (owner session) and polled by the Mac's capture job (app token), and that poll is
 * what starts the run at the owner's first check-in of the day. 200 with `{ running,
 * confirmed, ended, startedAt, startedMinutes }`, 401 for anyone else.
 */
export async function GET(request: Request): Promise<Response> {
  const fromMac = isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV));
  if (
    !fromMac &&
    !isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET"))
  ) {
    return jsonError("Unauthorized", 401);
  }
  const now = new Date();
  try {
    const { doc } = await defaultPlanStore().read();
    const current = fromMac ? await startOnFirstCheckIn(doc, now) : doc;
    return respond(timelapseStatus(current, localDayKey(now)));
  } catch (error) {
    console.error("[timelapse] read failed", error);
    return jsonError("The timelapse could not be read.", 503);
  }
}

/**
 * Body `{ action }`. The owner sends "stop" to end it or "start" to resume after ending
 * it; the Mac sends "confirm" once it has really taken a frame, which is the only thing
 * that makes the control say it's recording. The server's clock sets every time.
 */
export async function POST(request: Request): Promise<Response> {
  const bearer = isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV));
  if (
    !bearer &&
    !isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET"))
  ) {
    return jsonError("Unauthorized", 401);
  }
  const body: unknown = await request.json().catch(() => null);
  const action =
    typeof body === "object" && body !== null && "action" in body
      ? body.action
      : null;
  if (action !== "start" && action !== "stop" && action !== "confirm") {
    return jsonError("Invalid timelapse action", 400);
  }
  if (action === "confirm" && !bearer)
    return jsonError("Only the Mac can confirm", 401);
  const now = new Date();
  const today = localDayKey(now);
  try {
    const doc = await updatePlan(
      defaultPlanStore(),
      { op: "timelapse", action },
      today,
      now.toISOString(),
    );
    return respond(timelapseStatus(doc, today));
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[timelapse] save failed", error);
    return jsonError("The timelapse could not be changed.", 503);
  }
}
