import { appTimeZone, localDayKey, localHour, quietHourEnd } from "@/lib/time";
import type { SnapshotRow } from "@/lib/types";

// The daily clock-in: at the desk by the deadline local, every day, no off days.
// Single source of the rule for the Ledger, the tally, and the Telegram nudge.
// First day the rule applies. Earlier days predate it and carry no mark.
export const CLOCK_IN_SINCE = "2026-11-24";
// Local "HH:MM" deadlines, newest first. Each day is held to the deadline in
// force on it, so moving the deadline never rejudges a day already marked.
const CLOCK_IN_DEADLINES = [
  { since: "2026-11-25", due: "05:45" },
  { since: CLOCK_IN_SINCE, due: "06:15" },
];
// The deadline in force from today on.
export const CLOCK_IN_DUE = CLOCK_IN_DEADLINES[0].due;

export function clockInDue(day: string): string {
  return (CLOCK_IN_DEADLINES.find((deadline) => day >= deadline.since) ?? CLOCK_IN_DEADLINES[CLOCK_IN_DEADLINES.length - 1]).due;
}
// Late clock-ins let slide inside any rolling window; the next late one inside
// it is an offense. Roughly the common "three tardies in 30 days" standard,
// held on a seven-day schedule. A no-show is always an offense.
export const LATE_ALLOWANCE = 2;
export const LATE_WINDOW_DAYS = 30;

// "waiting": today, not at the desk yet. Never an offense until the day ends.
export type ClockInStatus = "on_time" | "late" | "no_show" | "waiting";

export type ClockInMark = {
  status: ClockInStatus;
  arrivedAt: string | null; // local "HH:MM" of the first frame at the desk
  due: string; // local "HH:MM" deadline in force that day
  minutesLate: number;
  offense: boolean;
};

export type ClockInRecord = {
  since: string;
  lateInWindow: number; // late clock-ins in the last LATE_WINDOW_DAYS days
  noShowsInWindow: number;
  offensesInWindow: number;
  slidesLeft: number; // late clock-ins still allowed before the next is an offense
  onTimeStreak: number; // consecutive on-time days ending today (or yesterday while today waits)
};

export function minuteOfClock(clock: string): number {
  const [hour, minute] = clock.split(":").map(Number);
  return hour * 60 + minute;
}

export function minutesLate(arrivedAt: string, due: string): number {
  return Math.max(0, minuteOfClock(arrivedAt) - minuteOfClock(due));
}

function localClock(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0") % 24;
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

/**
 * The local "HH:MM" of each day's first frame at the desk, keyed by local day.
 * Frames before the morning capture start belong to the previous night, so a
 * late-night session past midnight never counts as the next day's clock-in.
 */
export function firstArrivals(
  snapshots: Pick<SnapshotRow, "capturedAt" | "present">[],
  timeZone = appTimeZone(),
): Map<string, string> {
  const arrivals = new Map<string, string>();
  const sorted = [...snapshots].sort((left, right) => left.capturedAt.localeCompare(right.capturedAt));
  for (const snapshot of sorted) {
    const at = new Date(snapshot.capturedAt);
    if (!snapshot.present || localHour(at, timeZone) < quietHourEnd) {
      continue;
    }
    const day = localDayKey(at, timeZone);
    if (!arrivals.has(day)) {
      arrivals.set(day, localClock(at, timeZone));
    }
  }
  return arrivals;
}

function shiftDay(day: string, count: number): string {
  const at = new Date(`${day}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + count);
  return at.toISOString().slice(0, 10);
}

/**
 * Marks every tracked day and tallies the rolling record as of `today`.
 *
 * `arrivals` holds what is known per day: a clock-in time, or null when the
 * day's frames were seen and none was at the desk. A day it does not mention
 * has no evidence either way and gets no mark.
 *
 * A day is tracked when it is a real elapsed day (`inRange`) on or after
 * CLOCK_IN_SINCE. A late clock-in is an offense once more than LATE_ALLOWANCE
 * late days fall in the LATE_WINDOW_DAYS days ending on it. A past day with no
 * frame at the desk is a no-show, and always an offense. Today without an
 * arrival is still waiting.
 */
export function markClockIns(
  days: { day: string; inRange: boolean }[],
  arrivals: Map<string, string | null>,
  today: string,
): { marks: Map<string, ClockInMark>; record: ClockInRecord } {
  const marks = new Map<string, ClockInMark>();
  const lateDays: string[] = [];
  const tracked = days
    .filter((day) => day.inRange && day.day >= CLOCK_IN_SINCE && day.day <= today)
    .map((day) => day.day)
    .sort();

  for (const day of tracked) {
    if (!arrivals.has(day) && day !== today) {
      continue;
    }
    const arrivedAt = arrivals.get(day) ?? null;
    const due = clockInDue(day);
    if (arrivedAt === null) {
      const waiting = day === today;
      marks.set(day, { status: waiting ? "waiting" : "no_show", arrivedAt, due, minutesLate: 0, offense: !waiting });
      continue;
    }
    const late = minutesLate(arrivedAt, due);
    if (late === 0) {
      marks.set(day, { status: "on_time", arrivedAt, due, minutesLate: 0, offense: false });
      continue;
    }
    lateDays.push(day);
    const windowStart = shiftDay(day, -(LATE_WINDOW_DAYS - 1));
    const lateInWindow = lateDays.filter((lateDay) => lateDay >= windowStart).length;
    marks.set(day, { status: "late", arrivedAt, due, minutesLate: late, offense: lateInWindow > LATE_ALLOWANCE });
  }

  const windowStart = shiftDay(today, -(LATE_WINDOW_DAYS - 1));
  const marked = tracked.filter((day) => marks.has(day));
  const inWindow = marked.filter((day) => day >= windowStart).map((day) => marks.get(day)!);
  const lateInWindow = inWindow.filter((mark) => mark.status === "late").length;

  let onTimeStreak = 0;
  for (let index = marked.length - 1; index >= 0; index -= 1) {
    const mark = marks.get(marked[index])!;
    if (mark.status === "waiting") continue;
    if (mark.status !== "on_time") break;
    onTimeStreak += 1;
  }

  return {
    marks,
    record: {
      since: CLOCK_IN_SINCE,
      lateInWindow,
      noShowsInWindow: inWindow.filter((mark) => mark.status === "no_show").length,
      offensesInWindow: inWindow.filter((mark) => mark.offense).length,
      slidesLeft: Math.max(0, LATE_ALLOWANCE - lateInWindow),
      onTimeStreak,
    },
  };
}
