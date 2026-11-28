import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { PlanRuleError } from "@/lib/plan";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import { buildVoiceReview, voicePrompt } from "@/lib/plan-voice";
import { defaultVoiceAudioStore } from "@/lib/plan-voice-audio";
import { isValidDayKey, localDayKey, shiftDay } from "@/lib/time";

export const dynamic = "force-dynamic";

/** Three minutes at the page's 12 kHz mono, inside Vercel's 4.5 MB request limit. */
const MAX_AUDIO_BYTES = 4_400_000;
const MAX_TRANSCRIPT_LENGTH = 20_000;
const APP_TOKEN_ENV = "TALLY_APP_TOKEN";

const fromMac = (request: Request) =>
  isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV));
const noStore = { "cache-control": "no-store" };

/**
 * The owner's recording, as a WAV body, waiting for the Mac to transcribe it. Owner
 * session only, checked before the audio is read, and capped per day. 200 `{ doc }`,
 * 400 no audio, 401 not the owner, 409 today's cap reached, 413 too long.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET")))
    return jsonError("Unauthorized", 401);
  const audio = Buffer.from(await request.arrayBuffer());
  if (audio.length === 0) return jsonError("No audio", 400);
  if (audio.length > MAX_AUDIO_BYTES)
    return jsonError("That note is over three minutes.", 413);
  const now = new Date();
  const today = localDayKey(now);
  try {
    await defaultVoiceAudioStore().save(today, audio);
    const doc = await updatePlan(
      defaultPlanStore(),
      { op: "queueVoice" },
      today,
      now.toISOString(),
    );
    return Response.json({ doc }, { headers: noStore });
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[voice] couldn't save the recording", error);
    return jsonError("That didn't save. Try again.", 503);
  }
}

/**
 * For the owner's page: `{ doc }`, to watch for the finished note. For the Mac's
 * worker: `{ job: { day, prompt } | null }`, or the recording's bytes with `?audio=DAY`.
 * 401 for anyone else, 404 when that recording is gone.
 */
export async function GET(request: Request): Promise<Response> {
  const mac = fromMac(request);
  if (!mac && !isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET")))
    return jsonError("Unauthorized", 401);
  try {
    const { doc } = await defaultPlanStore().read();
    if (!mac) return Response.json({ doc }, { headers: noStore });
    const audioDay = new URL(request.url).searchParams.get("audio");
    if (audioDay !== null) {
      if (!isValidDayKey(audioDay)) return jsonError("Invalid day", 400);
      const audio = await defaultVoiceAudioStore().read(audioDay);
      return audio
        ? new Response(new Uint8Array(audio), {
            headers: { "content-type": "audio/wav", ...noStore },
          })
        : jsonError("No recording", 404);
    }
    const job = doc.voiceJob && !doc.voiceJob.failed ? doc.voiceJob : null;
    return Response.json(
      {
        job: job && {
          day: job.day,
          prompt: voicePrompt(doc, job.day, shiftDay(job.day, 1)),
        },
      },
      { headers: noStore },
    );
  } catch (error) {
    console.error("[voice] read failed", error);
    return jsonError("Couldn't read that.", 503);
  }
}

/**
 * The Mac's result: `{ day, transcript, reply }`, or `{ day, failed: true }` when it
 * couldn't transcribe. `reply` is the local model's answer, or null when this Mac has
 * no model, in which case the transcript is still saved. The recording is deleted either
 * way, once the note is saved or marked failed. App token only.
 */
export async function PUT(request: Request): Promise<Response> {
  if (!fromMac(request)) return jsonError("Unauthorized", 401);
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== "object" || body === null)
    return jsonError("Invalid result", 400);
  const { day, transcript, reply, failed } = body as Record<string, unknown>;
  if (typeof day !== "string" || !isValidDayKey(day))
    return jsonError("Invalid day", 400);
  const now = new Date();
  const today = localDayKey(now);
  const store = defaultPlanStore();
  try {
    if (failed === true) {
      const doc = await updatePlan(
        store,
        { op: "failVoice" },
        today,
        now.toISOString(),
      );
      await defaultVoiceAudioStore().remove(day);
      return Response.json({ job: doc.voiceJob }, { headers: noStore });
    }
    if (
      typeof transcript !== "string" ||
      !transcript.trim() ||
      transcript.length > MAX_TRANSCRIPT_LENGTH
    ) {
      return jsonError("Invalid transcript", 400);
    }
    const review = buildVoiceReview(
      transcript,
      typeof reply === "string" ? reply : null,
      day,
      shiftDay(day, 1),
      now.toISOString(),
      () => crypto.randomUUID(),
    );
    await updatePlan(
      store,
      { op: "saveReview", review },
      today,
      now.toISOString(),
    );
    await defaultVoiceAudioStore().remove(day);
    return Response.json({ review }, { headers: noStore });
  } catch (error) {
    console.error("[voice] couldn't save the result", error);
    return jsonError("Couldn't save that.", 503);
  }
}
