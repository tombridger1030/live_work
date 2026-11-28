import OpenAI from "openai";
import { getOptionalEnv } from "@/lib/env";
import { clockInDue, minuteOfClock } from "@/lib/clock-in";
import { syncCortalActivity } from "@/lib/github-activity";
import { newOutreachSends } from "@/lib/ledger";
import { getDisplayedLedger } from "@/lib/ledger-server";
import { readClockInDues } from "@/lib/plan-store";
import {
  appendNudgeMessage,
  getSettings,
  latestSnapshot,
  setNudgeState,
} from "@/lib/store";
import { sendTelegram } from "@/lib/telegram";
import { appTimeZone, localDayKey, quietHourEnd } from "@/lib/time";
import {
  captureFreshnessForMirror,
  captureHealthForMirror,
  readLatestMirror,
} from "@/lib/mirror";
import { captureMonitorAction } from "@/lib/capture-health";
import type { NudgeState } from "@/lib/types";

// Outreach pace ladder: by each local wall-clock time you should have logged at
// least `share` of today's reachout bar, else a nudge fires once. Shares, not
// counts, so the ladder tracks whatever weekly goal is in force (see
// `checkpointTarget`). Single source of the pace shape (tune here, nowhere else).
export const CHECKPOINTS = [
  { at: "10:30", share: 0.28 },
  { at: "13:30", share: 0.56 },
  { at: "15:30", share: 0.84 },
  { at: "20:00", share: 1 },
] as const;

/**
 * The outreach count a checkpoint demands, given today's catch-up bar (see
 * lib/outreach-pace.ts). Rounds to whole messages so the nudge asks for
 * something sendable, and the 20:00 checkpoint lands exactly on the same number
 * the day report shows. Returns 0 when the bar rounds away, which reads as "no
 * checkpoint to miss" at the call site.
 */
export function checkpointTarget(
  share: number,
  dailyReachoutTarget: number,
): number {
  return Math.max(0, Math.round(share * dailyReachoutTarget));
}

const AWAY_GRACE_MIN = 20; // off-camera this long with no commit -> "wandered off"
const COMMIT_SUPPRESS_MIN = 30; // a commit newer than this silences the away nudge
const AWAY_RENUDGE_MIN = 30; // min gap between repeat away nudges
const PRESENCE_FRESH_MIN = 10; // a capture older than this can't prove present/away
export const MAX_SNOOZE_MIN = 240; // hard cap on a single granted mute (4h)

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_SNOOZE_MODEL = "mistralai/mistral-small-24b-instruct-2501"; // eval winner (8/8, cheapest >=0.9); override via SNOOZE_MODEL

export type SnoozeVerdict = {
  action: "grant" | "challenge";
  minutes: number;
  message: string;
};

export const SNOOZE_SYSTEM_PROMPT =
  "You gate mute requests for a work-accountability bot; the user is trying to pause nudges. " +
  'Reply ONLY JSON {"action":"grant"|"challenge","minutes":<int 0-240>,"message":"<short reply to send>"}. ' +
  'GRANT a realistic pause for a plausible activity at this time (lunch~30, gym~90, jiu jitsu/jj~120, errand~20; honor an explicit duration like "2h"). ' +
  "CHALLENGE with minutes:0 and a brief skeptical push-back when ANY of these hold: " +
  '(1) the activity does not fit the clock: a meal outside its window is implausible: lunch fits ~11:00-14:00, breakfast ~06:00-10:00, dinner ~17:00-21:00, so e.g. "lunch" at 15:00 MUST be challenged; ' +
  "(2) the message is vague or unparseable (e.g. random letters, no real activity); " +
  "(3) they have already been muted a lot today (roughly 180+ minutes). Never exceed 240.";

// Fail-open verdict: an interpreter outage must never trap the user in nagging,
// so a model/network/parse failure grants a short, safe mute instead.
export const SNOOZE_FALLBACK: SnoozeVerdict = {
  action: "grant",
  minutes: 30,
  message: "🔕 Muted 30m.",
};

export function snoozeUserPrompt(
  ctx: { localTime: string; snoozeMinutesToday: number },
  text: string,
): string {
  return `Local time ${ctx.localTime}. Muted so far today: ${ctx.snoozeMinutesToday} min. Message: "${text}"`;
}

// Parse a model reply into a verdict, tolerating code fences or stray prose.
// Clamps grant minutes to 0..MAX_SNOOZE_MIN, forces challenge minutes to 0, and
// coerces an unknown action to "challenge". Throws only when there is no JSON
// object at all; interpretSnooze turns that into the fail-open grant.
export function parseSnoozeVerdict(
  content: string | null | undefined,
): SnoozeVerdict {
  if (!content || content.trim().length === 0) {
    throw new Error("snooze interpreter returned no content");
  }
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : content;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("snooze interpreter returned no JSON object");
  }
  const parsed = JSON.parse(body.slice(start, end + 1)) as {
    action?: unknown;
    minutes?: unknown;
    message?: unknown;
  };
  const action: SnoozeVerdict["action"] =
    parsed.action === "grant" ? "grant" : "challenge";
  const rawMinutes = Number(parsed.minutes);
  const minutes =
    action === "challenge"
      ? 0
      : Math.max(
          0,
          Math.min(
            MAX_SNOOZE_MIN,
            Number.isFinite(rawMinutes) ? Math.round(rawMinutes) : 0,
          ),
        );
  const message =
    typeof parsed.message === "string" && parsed.message.trim().length > 0
      ? parsed.message
      : action === "grant"
        ? `🔕 Muted ${minutes}m.`
        : "🤨 Really, what's actually going on?";
  return { action, minutes, message };
}

export function snoozeModel(): string {
  return getOptionalEnv("SNOOZE_MODEL") || DEFAULT_SNOOZE_MODEL;
}

// OpenRouter-backed OpenAI-compatible client for the interpreter. Same base URL,
// key fallbacks, and attribution headers as the vision path. Throws when no key
// is configured so interpretSnooze can fail open.
export function snoozeClient(): OpenAI {
  const apiKey =
    getOptionalEnv("OPENROUTER_API_KEY") || getOptionalEnv("OPENROUTER_KEY");
  if (!apiKey) {
    throw new Error("Missing OPENROUTER_API_KEY or OPENROUTER_KEY");
  }
  return new OpenAI({
    apiKey,
    baseURL:
      getOptionalEnv("WORK_LIVE_OPENROUTER_BASE_URL") ||
      DEFAULT_OPENROUTER_BASE_URL,
    defaultHeaders: {
      "HTTP-Referer":
        getOptionalEnv("WORK_LIVE_PUBLIC_URL") ||
        "https://tally-focus.vercel.app",
      "X-Title": "work-live",
    },
    maxRetries: 0,
  });
}

/**
 * One raw interpreter call, shared by production `interpretSnooze` and the model
 * eval so both exercise the identical prompt, request, and parse. Returns the
 * parsed verdict plus token usage (for the eval's cost estimate). Throws on
 * network/parse errors; `interpretSnooze` wraps this to fail open.
 */
export async function runSnoozeCompletion(
  openai: OpenAI,
  model: string,
  text: string,
  ctx: { localTime: string; snoozeMinutesToday: number },
): Promise<{
  verdict: SnoozeVerdict;
  promptTokens: number | null;
  completionTokens: number | null;
}> {
  const completion = await openai.chat.completions.create({
    model,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SNOOZE_SYSTEM_PROMPT },
      { role: "user", content: snoozeUserPrompt(ctx, text) },
    ],
    max_tokens: 200,
    temperature: 0,
  });
  return {
    verdict: parseSnoozeVerdict(completion.choices[0]?.message?.content),
    promptTokens: completion.usage?.prompt_tokens ?? null,
    completionTokens: completion.usage?.completion_tokens ?? null,
  };
}

/**
 * Judges one owner reply to a nudge: grant a plausible mute (with minutes) or
 * challenge an implausible/vague/over-used one (no mute). Fails OPEN: any
 * model, network, or parse error returns SNOOZE_FALLBACK (a short grant) so an
 * interpreter outage never traps the user in nagging.
 */
export async function interpretSnooze(
  text: string,
  ctx: { localTime: string; snoozeMinutesToday: number },
  model: string = snoozeModel(),
): Promise<SnoozeVerdict> {
  try {
    return (await runSnoozeCompletion(snoozeClient(), model, text, ctx))
      .verdict;
  } catch (error) {
    console.warn(
      "[work-live] snooze interpreter failed, granting fallback:",
      (error as Error).message,
    );
    return SNOOZE_FALLBACK;
  }
}

function localParts(now: Date): { today: string; hh: number; mm: number } {
  const timeZone = appTimeZone();
  const today = localDayKey(now, timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const hh =
    Number(parts.find((part) => part.type === "hour")?.value ?? "0") % 24;
  const mm = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return { today, hh, mm };
}

// "HH:MM" local wall-clock: the context the interpreter needs to judge whether
// an excuse is plausible for the time of day.
export function localClock(now: Date = new Date()): string {
  const { hh, mm } = localParts(now);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function hmToMinutes(hm: string): number {
  const [hh, mm] = hm.split(":").map(Number);
  return hh * 60 + mm;
}

function freshNudgeState(day: string): NudgeState {
  return {
    day,
    sentClockIn: false,
    lastPresentAt: null,
    lastAwayNudgeAt: null,
    checkpointsSent: {},
    snoozeMinutesToday: 0,
    captureIncident: null,
  };
}

// Today's nudge state, or a fresh one when it is missing or from a prior day.
// Shared by the cron sweep and the reply webhook so mute-minute accounting and
// per-nudge idempotence use one definition.
export function currentNudgeState(
  state: NudgeState | null,
  now: Date = new Date(),
): NudgeState {
  const { today } = localParts(now);
  return state && state.day === today
    ? { ...state, captureIncident: state.captureIncident ?? null }
    : freshNudgeState(today);
}

async function monitorCapture(state: NudgeState, now: Date): Promise<void> {
  const snapshot = await readLatestMirror(now);
  if (!snapshot) return;

  const health = captureHealthForMirror(snapshot);
  const freshness = captureFreshnessForMirror(snapshot, now);
  if (!freshness.expected) return;

  const send = async (kind: string, text: string): Promise<boolean> => {
    try {
      await sendTelegram(text);
      await appendNudgeMessage({ direction: "out", kind, text });
      return true;
    } catch (error) {
      console.warn(
        `[work-live] capture alert send failed (${kind}):`,
        (error as Error).message,
      );
      return false;
    }
  };

  const action = captureMonitorAction(health, freshness, state.captureIncident);
  if (action.kind === "failure") {
    const age =
      action.ageMinutes === null ? "never" : `${action.ageMinutes}m ago`;
    if (
      await send(
        "capture-failure",
        `🚨 Tally capture alert: ${freshness.reason ?? "stale capture"}; last image ${age}.`,
      )
    ) {
      state.captureIncident = { key: action.key, startedAt: now.toISOString() };
    }
  } else if (action.kind === "recovery") {
    const recovered = await send(
      "capture-recovery",
      "✅ Tally capture recovered; a new image is arriving again.",
    );
    if (recovered) state.captureIncident = null;
  }
}

/**
 * The server accountability sweep, run every ~5 minutes by an external cron.
 * Idempotent: per-day `NudgeState` (persisted on the settings row) guarantees
 * each nudge fires at most once until its condition resets, so repeated calls in
 * the same window never double-buzz. Silent while paused, snoozed, or before 6am.
 * GitHub synchronization is independent of those nudge gates: paused/snoozed
 * sweeps still keep Ledger current. GitHub failure is non-fatal and `now` is
 * injectable for tests.
 */
export async function evaluateAndNudge(now: Date = new Date()): Promise<void> {
  const { today, hh, mm } = localParts(now);
  let activity: Awaited<ReturnType<typeof syncCortalActivity>> = null;
  try {
    activity = await syncCortalActivity(today);
  } catch (error) {
    console.warn(
      "[work-live] GitHub activity sync failed:",
      (error as Error).message,
    );
  }

  const settings = await getSettings();
  const state = currentNudgeState(settings.nudgeState, now);
  if (!settings.paused) await monitorCapture(state, now);
  if (settings.paused) {
    await setNudgeState(state);
    return;
  }
  if (
    settings.snoozeUntil &&
    now.getTime() < new Date(settings.snoozeUntil).getTime()
  ) {
    await setNudgeState(state);
    return;
  }

  if (hh < quietHourEnd) {
    return;
  }
  const minutesOfDay = hh * 60 + mm;

  const latest = await latestSnapshot();
  const fresh =
    latest !== null &&
    now.getTime() - new Date(latest.capturedAt).getTime() <=
      PRESENCE_FRESH_MIN * 60000;
  const presentNow =
    fresh &&
    latest !== null &&
    (latest.status === "present" || latest.status === "locked_in");
  if (presentNow) {
    state.lastPresentAt = now.toISOString();
  }

  // A recent landed commit suppresses only the away nudge. A failed or absent
  // GitHub connection leaves this null without interrupting the rest of the sweep.
  const lastCommitAt =
    activity && activity.commits > 0 ? activity.lastCommitAt : null;

  // Pace against the same assembled ledger the board shows (the deployed
  // overlay included), so a nudge can never disagree with the day report: the
  // day's new outreach, where bonus emails never count.
  const ledger = await getDisplayedLedger(now);
  const todayRow = ledger?.days.find((day) => day.day === today) ?? null;
  const outreach = todayRow?.sends ? newOutreachSends(todayRow.sends) : null;
  const dailyOutreachTarget = outreach?.required ?? null;
  const outreachSent = outreach?.done ?? 0;

  // Fire a nudge: send + log, marking sent only when BOTH succeed so a transient
  // Telegram failure re-fires next cycle instead of being silently dropped.
  const fire = async (kind: string, text: string): Promise<boolean> => {
    try {
      await sendTelegram(text);
      await appendNudgeMessage({ direction: "out", kind, text });
      return true;
    } catch (error) {
      console.warn(
        `[work-live] nudge send failed (${kind}):`,
        (error as Error).message,
      );
      return false;
    }
  };

  // Clock-in: past today's deadline and no fresh presence seen yet today. The
  // Ledger records the late mark on its own; this tells you while it still counts.
  const clockInDueToday = (await readClockInDues()).get(today) ?? clockInDue(today);
  if (
    minutesOfDay > minuteOfClock(clockInDueToday) &&
    state.lastPresentAt === null &&
    !state.sentClockIn
  ) {
    if (await fire("clock-in", `⏰ Past ${clockInDueToday.replace(/^0/, "")}. You're late to clock in. Get to your desk.`)) {
      state.sentClockIn = true;
    }
  }

  // Wandered off: off-camera past the grace window, no recent commit, throttled.
  if (fresh && state.lastPresentAt) {
    const awayMs = now.getTime() - new Date(state.lastPresentAt).getTime();
    const commitClear =
      lastCommitAt === null ||
      now.getTime() - new Date(lastCommitAt).getTime() >=
        COMMIT_SUPPRESS_MIN * 60000;
    const renudgeClear =
      now.getTime() -
        (state.lastAwayNudgeAt
          ? new Date(state.lastAwayNudgeAt).getTime()
          : 0) >=
      AWAY_RENUDGE_MIN * 60000;
    if (awayMs >= AWAY_GRACE_MIN * 60000 && commitClear && renudgeClear) {
      const mins = Math.round(awayMs / 60000);
      if (await fire("away", `👀 Away ${mins}m, no commits. wyd?`)) {
        state.lastAwayNudgeAt = now.toISOString();
      }
    }
  }

  // Outreach checkpoints: behind the pace target at this time, once each.
  for (const checkpoint of CHECKPOINTS) {
    if (dailyOutreachTarget === null) {
      break;
    }
    const target = checkpointTarget(checkpoint.share, dailyOutreachTarget);
    if (
      minutesOfDay >= hmToMinutes(checkpoint.at) &&
      outreachSent < target &&
      !state.checkpointsSent[checkpoint.at]
    ) {
      const remaining = target - outreachSent;
      if (
        await fire(
          "checkpoint",
          `📤 Outreach ${outreachSent}/${target} by ${checkpoint.at}: send ${remaining}.`,
        )
      ) {
        state.checkpointsSent[checkpoint.at] = true;
      }
    }
  }

  await setNudgeState(state);
}
