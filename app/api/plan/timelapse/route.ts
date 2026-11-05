import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import {
  localMinutes,
  PlanRuleError,
  timelapseStatus,
  type TimelapseAction,
} from "@/lib/plan";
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
 * Whether the day's timelapse should be recording. Read by the button at the top of
 * Tally (owner session) and by the Mac's capture job (app token), which polls this.
 * 200 with `{ running, confirmed, startedAt, startedMinutes }`, 401 for anyone else.
 */
export async function GET(request: Request): Promise<Response> {
  if (
    !isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV)) &&
    !isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET"))
  ) {
    return jsonError("Unauthorized", 401);
  }
  try {
    const { doc } = await defaultPlanStore().read();
    return respond(timelapseStatus(doc, localDayKey(new Date())));
  } catch (error) {
    console.error("[timelapse] read failed", error);
    return jsonError("The timelapse could not be read.", 503);
  }
}

/**
 * Body `{ action }`. The owner sends "start" or "stop"; the Mac sends "confirm"
 * once it has really taken a frame, which is the only thing that makes the button
 * say it's recording. The server's clock sets every time.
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
      { op: "timelapse", action: action as TimelapseAction },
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
