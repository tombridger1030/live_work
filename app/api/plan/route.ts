import { isOwnerMutationAuthorized, jsonError } from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { parsePlanChange, PlanRuleError, type PlanChange } from "@/lib/plan";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import { localDayKey } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * Applies one change to the owner's plan and returns the saved document.
 *
 * Owner only, checked before the body is read. The server's clock decides what
 * "today" and timer times are; the browser's is never trusted. Responses: 200
 * saved, 400 malformed, 401 not the owner, 409 refused by a plan rule (the
 * message is safe to show), 503 storage failed and nothing was saved.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET"))) {
    return jsonError("Unauthorized", 401);
  }
  let change: PlanChange;
  try {
    change = parsePlanChange(await request.json());
  } catch {
    return jsonError("Invalid plan change", 400);
  }
  const now = new Date();
  try {
    const doc = await updatePlan(defaultPlanStore(), change, localDayKey(now), now.toISOString());
    return Response.json({ doc }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[plan] save failed", error);
    return jsonError("The plan could not be saved.", 503);
  }
}
