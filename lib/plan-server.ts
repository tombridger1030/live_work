import type { DayActivityDigest } from "@/lib/activity-digest";
import { readActivityDigest } from "@/lib/activity-digest-store";
import { getDashboardData } from "@/lib/dashboard";
import { getLedgerData } from "@/lib/ledger-server";
import type { LedgerData } from "@/lib/ledger";
import { isMirrorHost, readLatestMirror, readMirror } from "@/lib/mirror";
import { localMinutes, weekDays, type PlanDoc } from "@/lib/plan";
import type { PresenceFrame } from "@/lib/plan-actuals";
import { defaultPlanStore } from "@/lib/plan-store";
import {
  appTimeZone,
  captureIntervalMinutes,
  isValidDayKey,
  localDayKey,
  weekStartForDay,
} from "@/lib/time";

export type PlanDayEvidence = {
  loggedHours: number;
  /** Time and presence only. The page works out sittings and what happened from these, so both follow plan edits. */
  frames: PresenceFrame[];
};

export type PlanPageData = {
  doc: PlanDoc;
  weekStart: string;
  today: string;
  nowIso: string;
  /**
   * Local minutes at `nowIso`, by the server's clock and zone data. The page counts
   * forward from this instead of asking the browser: runtimes ship different zone
   * data (Node 20 and current Chromium disagree on Vancouver by an hour), and the
   * now line must agree with the frames and blocks the server placed.
   */
  nowMinutes: number;
  days: Record<string, PlanDayEvidence>;
  /** The Mac's activity digest for each elapsed day that has one. Missing or unreadable days are absent. */
  activity: Record<string, DayActivityDigest>;
  /** Capture history couldn't be read; hours may be low. The plan itself still works. */
  evidenceUnavailable: boolean;
};

type DayFrames = { frames: PresenceFrame[] } | null;

/**
 * Loads one elapsed day's frames, keeping only time and presence. Thumbnails and
 * notes are deliberately left behind so they can't travel with the plan payload.
 */
export async function readDayFrames(
  day: string,
  now: Date,
  timeZone: string,
): Promise<DayFrames> {
  const data = isMirrorHost()
    ? (await readMirror(day, now))?.data
    : await getDashboardData(now, day);
  if (!data) return null;
  const frames = Object.values(data.hourlyFrames).flat();
  return {
    frames: frames.map((frame) => ({
      minute: localMinutes(new Date(frame.capturedAt), timeZone),
      present: frame.present,
    })),
  };
}

async function readLedger(now: Date): Promise<LedgerData | null> {
  if (isMirrorHost()) return (await readLatestMirror(now))?.ledger ?? null;
  return getLedgerData(now);
}

/**
 * Everything the plan page shows for one week. Call only after confirming the
 * owner: the result holds private plan data.
 *
 * A bad plan document throws, because showing an empty plan over a saved one
 * invites the owner to overwrite it. Capture history failing does not: it only
 * sets `evidenceUnavailable`, and elapsed days read as zero hours. `week` that
 * isn't a valid day key falls back to this week.
 */
export async function loadPlanPage(
  now: Date,
  week: string | undefined,
): Promise<PlanPageData> {
  const timeZone = appTimeZone();
  const today = localDayKey(now);
  const weekStart = weekStartForDay(week && isValidDayKey(week) ? week : today);
  const elapsed = weekDays(weekStart).filter((day) => day <= today);
  const { doc } = await defaultPlanStore().read();

  const [[ledgerResult, ...frameResults], digests] = await Promise.all([
    Promise.allSettled([
      readLedger(now),
      ...elapsed.map((day) => readDayFrames(day, now, timeZone)),
    ]),
    Promise.all(elapsed.map(readActivityDigest)),
  ]);
  const activity = Object.fromEntries(
    digests.flatMap((digest) => (digest ? [[digest.day, digest]] : [])),
  );
  const ledger =
    ledgerResult.status === "fulfilled"
      ? (ledgerResult.value as LedgerData | null)
      : null;
  let evidenceUnavailable =
    ledgerResult.status === "rejected" || (elapsed.length > 0 && !ledger);
  const nowMinutes = localMinutes(now, timeZone);

  const days: Record<string, PlanDayEvidence> = {};
  elapsed.forEach((day, index) => {
    const result = frameResults[index];
    if (result.status === "rejected") {
      evidenceUnavailable = true;
      console.error("[plan] capture history failed", day, result.reason);
    }
    const dayFrames =
      result.status === "fulfilled" ? (result.value as DayFrames) : null;
    const frames = dayFrames?.frames ?? [];
    const presentHours =
      (frames.filter((frame) => frame.present).length *
        captureIntervalMinutes) /
      60;
    days[day] = {
      loggedHours:
        ledger?.days.find((candidate) => candidate.day === day)
          ?.creditedHours ?? presentHours,
      frames,
    };
  });

  return {
    doc,
    weekStart,
    today,
    nowIso: now.toISOString(),
    nowMinutes,
    days,
    activity,
    evidenceUnavailable,
  };
}
