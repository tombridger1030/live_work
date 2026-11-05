import {
  createSignInCode,
  isBearerAuthorized,
  isSignInCodeValid,
  jsonError,
  ownerSessionCookie,
} from "@/lib/auth";
import { getOptionalEnv, isProductionLike } from "@/lib/env";

export const dynamic = "force-dynamic";

/**
 * Signs the owner in from the Mac without typing the secret. The menu bar app holds
 * the plan token, asks here for a link, and opens it in the browser.
 *
 * POST with the token returns `{ url }`, holding a code that expires in 60 seconds.
 * 401 for anyone else. The token itself never goes in a URL.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isBearerAuthorized(request, getOptionalEnv("TALLY_APP_TOKEN")))
    return jsonError("Unauthorized", 401);
  const secret = getOptionalEnv("OWNER_SECRET");
  if (!secret) return jsonError("Sign-in is not configured", 503);
  const url = new URL("/api/plan/sign-in", request.url);
  url.searchParams.set("code", createSignInCode(secret));
  return Response.json(
    { url: url.toString() },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * Opening the link. Always lands on /plan: a good code arrives signed in for a year,
 * and a bad or expired one simply arrives at the sign-in form, learning nothing.
 */
export async function GET(request: Request): Promise<Response> {
  const secret = getOptionalEnv("OWNER_SECRET");
  const url = new URL(request.url);
  const headers = new Headers({
    location: new URL("/plan", request.url).toString(),
    "cache-control": "no-store",
  });
  if (secret && isSignInCodeValid(url.searchParams.get("code"), secret)) {
    headers.set("set-cookie", ownerSessionCookie(secret, isProductionLike()));
  }
  return new Response(null, { status: 303, headers });
}
