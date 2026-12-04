import {
  isBearerAuthorized,
  isOwnerMutationAuthorized,
  isOwnerReadAuthorized,
  jsonError,
} from "@/lib/auth";
import { readActivityDigest } from "@/lib/activity-digest-store";
import { getOptionalEnv } from "@/lib/env";
import { countNote, PlanRuleError } from "@/lib/plan";
import { draftReview } from "@/lib/plan-review-llm";
import { defaultPlanStore, updatePlan } from "@/lib/plan-store";
import {
  buildVoiceReview,
  MAX_NOTE_LENGTH,
  voicePrompt,
} from "@/lib/plan-voice";
import { defaultVoiceAudioStore } from "@/lib/plan-voice-audio";
import { isValidDayKey, localDayKey, shiftDay } from "@/lib/time";

export const dynamic = "force-dynamic";

/** Three minutes at the page's 12 kHz mono, inside Vercel's 4.5 MB request limit. */
const MAX_AUDIO_BYTES = 4_400_000;
const APP_TOKEN_ENV = "TALLY_APP_TOKEN";

const fromMac = (request: Request) =>
  isBearerAuthorized(request, getOptionalEnv(APP_TOKEN_ENV));
const noStore = { "cache-control": "no-store" };

/**
 * The owner's evening note. Owner session only, checked before the body is read, and
 * capped per day across spoken and typed notes.
 *
 * JSON `{ text, day? }` is a typed brain dump for `day` (default today, never a future
 * day). It's reviewed here and saved at once: 200 `{ doc, review }`, 400 empty or bad
 * day, 409 today's cap reached, 413 over 20,000 characters. With no model configured,
 * or one that fails, the text still saves with `planned: false`.
 *
 * Any other body is a WAV recording, queued for the Mac to transcribe: 200 `{ doc }`,
 * 400 no audio, 409 cap reached, 413 too long. 401 either way when not the owner.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isOwnerMutationAuthorized(request, getOptionalEnv("OWNER_SECRET")))
    return jsonError("Unauthorized", 401);
  if (request.headers.get("content-type")?.startsWith("application/json"))
    return saveTypedNote(request);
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

async function saveTypedNote(request: Request): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== "object" || body === null)
    return jsonError("Invalid note", 400);
  const { text, day } = body as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim())
    return jsonError("Write something first.", 400);
  if (text.length > MAX_NOTE_LENGTH)
    return jsonError("That's over 20,000 characters.", 413);
  const now = new Date();
  const today = localDayKey(now);
  const reviewDay = day ?? today;
  if (typeof reviewDay !== "string" || !isValidDayKey(reviewDay))
    return jsonError("Invalid day", 400);
  if (reviewDay > today) return jsonError("That day hasn't happened yet.", 400);
  const store = defaultPlanStore();
  try {
    const { doc } = await store.read();
    // Refuse before paying for a model call. Saving checks the cap again atomically.
    countNote(doc, today);
    const tomorrow = shiftDay(reviewDay, 1);
    const activity = await readActivityDigest(reviewDay);
    const reply = await draftReview(voicePrompt(doc, reviewDay, tomorrow, activity), text);
    const review = {
      ...buildVoiceReview(text, reply, reviewDay, tomorrow, now.toISOString(), () => crypto.randomUUID()),
      inputMode: "text" as const,
    };
    const saved = await updatePlan(
      store,
      { op: "saveReview", review },
      today,
      new Date().toISOString(),
    );
    return Response.json({ doc: saved, review }, { headers: noStore });
  } catch (error) {
    if (error instanceof PlanRuleError) return jsonError(error.message, 409);
    console.error("[voice] couldn't save the typed note", error);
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
          prompt: voicePrompt(doc, job.day, shiftDay(job.day, 1), await readActivityDigest(job.day)),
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
      transcript.length > MAX_NOTE_LENGTH
    ) {
      return jsonError("Invalid transcript", 400);
    }
    const review = {
      ...buildVoiceReview(
        transcript,
        typeof reply === "string" ? reply : null,
        day,
        shiftDay(day, 1),
        now.toISOString(),
        () => crypto.randomUUID(),
      ),
      inputMode: "voice" as const,
    };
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
