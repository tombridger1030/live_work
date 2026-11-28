import {
  assembleLedger,
  dayRange,
  LEDGER_WEEKS,
  ledgerArrivals,
  ledgerDues,
  ledgerEntryFromDay,
  WEEKLY_HOURS_TARGET,
  WEEKLY_REACHOUT_TARGET,
  type LedgerData,
  type WeeklyTargets,
} from "@/lib/ledger";
import { isValidDayKey, shiftDay, weekStartForDay } from "@/lib/time";
import type { WeeklyGoal } from "@/lib/types";
import { storedWeeklyGoal } from "@/lib/weekly-goal";

// A week as some Mac version published it. The Mac and the deployment update
// independently, so a snapshot may predate the per-channel goal shape.
type PublishedWeek = {
  weekStart: string;
  goal?: WeeklyTargets;
  reachoutsTarget?: number;
  hoursTarget?: number;
};

function publishedGoals(weeks: PublishedWeek[]): WeeklyGoal[] {
  return weeks.map((week) =>
    week.goal
      ? storedWeeklyGoal(week.weekStart, week.goal.outreach, week.goal.hours)
      : {
          weekStart: week.weekStart,
          reachouts: week.reachoutsTarget ?? WEEKLY_REACHOUT_TARGET,
          hours: week.hoursTarget ?? WEEKLY_HOURS_TARGET,
        },
  );
}

/**
 * Extends the last published Ledger through actual today before applying owner
 * overrides. New days have zero capture activity, never fabricated camera data.
 * Preserves source entries/goals and rebuilds all derived values within 13 weeks.
 *
 * This is the boundary for snapshots published by any Mac version: counts a
 * snapshot lacks read as 0 and legacy week targets become legacy goals, so the
 * result always has the current shape. `arrivals` replaces the published
 * clock-ins, since a Mac on an older version publishes none, and `dues` the
 * published deadlines, since an older Mac does not read the Plan.
 */
export function mirrorLedgerForToday(
  data: LedgerData,
  today: string,
  arrivals: Map<string, string | null> = ledgerArrivals(data.days),
  dues: Map<string, string> = ledgerDues(data.days),
): LedgerData {
  if (!isValidDayKey(today)) throw new Error("Invalid Ledger day");
  const monday = weekStartForDay(today);
  const cutoff = shiftDay(monday, -(LEDGER_WEEKS - 1) * 7);
  const start = data.startDay > cutoff ? data.startDay : cutoff;
  const rangeStart = data.days.find((day) => day.inRange)?.day ?? today;
  const entries = new Map(
    data.days
      .filter((day) => day.inRange)
      .map((day) => [day.day, ledgerEntryFromDay(day)]),
  );
  return assembleLedger(
    dayRange(start, shiftDay(monday, 6)),
    entries,
    new Map(data.days.map((day) => [day.day, day.hours])),
    today,
    rangeStart,
    publishedGoals(data.weeks as PublishedWeek[]),
    undefined,
    arrivals,
    dues,
  );
}
