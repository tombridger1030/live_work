import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { PlanRuleError } from "@/lib/plan";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import { parseVoiceReply, voicePrompt } from "@/lib/plan-voice";
import { localDayKey, shiftDay } from "@/lib/time";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Three minutes at the page's 12 kHz mono, inside Vercel's 4.5 MB request limit. */
const MAX_AUDIO_BYTES = 4_400_000;
const MODEL_TIMEOUT_MS = 100_000;
const DEFAULT_MODEL = "qwen/qwen3.8-omni-flash";
/** What the measurement compares. The app token can pick one; a browser can't. */
const TRIAL_MODELS = new Set([
  DEFAULT_MODEL,
  "xiaomi/mimo-v2.6-flash",
  "google/gemini-2.5-flash-lite",
  "google/gemini-2.5-flash",
]);

function chosenModel(request: Request, bearer: boolean): string | null {
  const asked = new URL(request.url).searchParams.get("model");
  if (!asked) return getOptionalEnv("TALLY_VOICE_MODEL") ?? DEFAULT_MODEL;
  return bearer && TRIAL_MODELS.has(asked) ? asked : null;
}

/**
 * Takes one evening voice note as a WAV body and saves the review it produces: the
 * transcript, what went wrong, what changes tomorrow, and a draft of tomorrow's blocks.
 *
 * Owner only, checked before the audio is read, and capped per day because each call
 * costs money. Nothing reaches the calendar here. Responses: 200 `{ doc, review }`,
 * 400 no usable audio, 401 not the owner, 409 today's cap reached, 413 too
 * long, 502 the model failed or answered nonsense, so the owner can simply try again.
 */
export async function POST(request: Request): Promise<Response> {
  const bearer = isBearerAuthorized(request, getOptionalEnv("TALLY_APP_TOKEN"));
  if (
    !bearer &&
    !isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET"))
  ) {
    return jsonError("Unauthorized", 401);
  }
  const model = chosenModel(request, bearer);
  if (!model) return jsonError("Unknown model", 400);
  // Comparing models with the app token: answers only, and the owner's plan is untouched.
  const trial = bearer && new URL(request.url).searchParams.has("model");
  const apiKey =
    getOptionalEnv("OPENROUTER_KEY") ?? getOptionalEnv("OPENROUTER_API_KEY");
  if (!apiKey) return jsonError("Voice notes aren't configured.", 503);
  const audio = Buffer.from(await request.arrayBuffer());
  if (audio.length === 0) return jsonError("No audio", 400);
  if (audio.length > MAX_AUDIO_BYTES)
    return jsonError("That note is over three minutes.", 413);

  const store = defaultPlanStore();
  const now = new Date();
  const today = localDayKey(now);
  const tomorrow = shiftDay(today, 1);
  let doc;
  try {
    doc = trial
      ? (await store.read()).doc
      : await updatePlan(store, { op: "countVoice" }, today, now.toISOString());
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[voice] couldn't read the plan", error);
    return jsonError("The note could not be saved.", 503);
  }

  let reply: {
    choices?: { message?: { content?: string } }[];
    usage?: unknown;
  };
  try {
    const response = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          usage: { include: true },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: voicePrompt(doc, today, tomorrow) },
                {
                  type: "input_audio",
                  input_audio: {
                    data: audio.toString("base64"),
                    format: "wav",
                  },
                },
              ],
            },
          ],
        }),
      },
    );
    if (response.status === 401 || response.status === 402) {
      console.error("[voice] the model key was refused", response.status);
      return jsonError(
        "Voice notes need a working AI key. Nothing was saved, and this isn't your recording's fault.",
        503,
      );
    }
    if (!response.ok)
      throw new Error(
        `model returned ${response.status}: ${(await response.text()).slice(0, 200)}`,
      );
    reply = (await response.json()) as typeof reply;
  } catch (error) {
    console.error("[voice] model call failed", model, error);
    return jsonError(
      "Couldn't hear that one. Your note wasn't saved; try again.",
      502,
    );
  }

  try {
    const review = parseVoiceReply(
      reply.choices?.[0]?.message?.content ?? "",
      today,
      tomorrow,
      now.toISOString(),
      () => crypto.randomUUID(),
    );
    if (trial) {
      return Response.json(
        { review, usage: reply.usage },
        { headers: { "cache-control": "no-store" } },
      );
    }
    const saved = await updatePlan(
      store,
      { op: "saveReview", review },
      today,
      now.toISOString(),
    );
    return Response.json(
      { doc: saved, review },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    console.error("[voice] unusable reply", model, error);
    return jsonError(
      "Couldn't make sense of that one. Your note wasn't saved; try again.",
      502,
    );
  }
}
