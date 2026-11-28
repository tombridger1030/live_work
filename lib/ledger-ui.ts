import type { ClockInMark } from "@/lib/clock-in";
import { newTouches } from "@/lib/ledger-fields";
import type {
  DaySends,
  LedgerDay,
  SendProgress,
  TargetSends,
} from "@/lib/ledger";
import { outreachGoalUnit, type OutreachGoal } from "@/lib/outreach-pace";

export type ProgressState = "behind" | "on pace" | "done";

export function progressState(value: number, target: number): ProgressState {
  if (target <= 0) {
    return "done";
  }
  const progress = value / target;
  if (progress >= 1) {
    return "done";
  }
  if (progress >= 0.7) {
    return "on pace";
  }
  return "behind";
}

// Tailwind tone for a progress state, shared by the Ledger board and the day
// report so "done / on pace / behind" always reads in the same color.
export function statusTone(state: ProgressState): string {
  switch (state) {
    case "done":
      return "text-emerald-300";
    case "on pace":
      return "text-amber-300";
    default:
      return "text-zinc-500";
  }
}

/**
 * Formats the Daily Trend's unique `YYYY-MM-DD` axis category as a compact day
 * number. The chart must keep the full date as its coordinate key; using this
 * displayed value as the key makes Jul 4 and Aug 4 resolve to the same point.
 */
export function ledgerChartDayTick(day: string): string {
  return String(Number(day.slice(-2)));
}

export function ledgerDayAriaLabel(day: LedgerDay): string {
  if (day.state === "future") {
    return `${day.weekdayLabel} ${day.label}, future day`;
  }

  if (day.dailyValue === null) {
    return `${day.weekdayLabel} ${day.label}: weekend, ${day.creditedHours.toFixed(1)} hours, ${newTouches(day)} touches`;
  }

  const clockIn = day.clockIn ? `, ${clockInSentence(day.clockIn)}` : "";
  return `${day.weekdayLabel} ${day.label}: ${day.dailyValue} activity points, ${newTouches(day)} touches, ${day.creditedHours.toFixed(1)} hours${clockIn}`;
}

// The owner's names for the sends after a request (decision 2026-10-14).
export const TOUCH_LABELS = {
  firstTouches: "1st touches", // first LinkedIn messages
  secondTouches: "2nd touches", // LinkedIn follow-ups
} as const;

// The owner's names for the four outreach targets (2026-11-14).
export const TARGET_LABELS = {
  emails: "Cold emails",
  connectionRequests: "LinkedIn requests",
  acceptFollowUps: "LinkedIn follow-ups",
  warmReachouts: "Warm reach-outs",
} as const satisfies Record<keyof TargetSends, string>;

/**
 * A day's sends in display order, named the way the owner names them. From
 * Nov 16, 2026 the four targets. Before then, new outreach by its bar's unit
 * ("Requests" or "Emails + requests"), then 1st touches, 2nd touches, and
 * "Replies". A day before the channel split (a combined "touches" bar)
 * tracked only new touches, so it shows just "Touches".
 *
 * @param outreachBar the day's own outreach bar (`targets.outreach`)
 */
export function sendLines(
  sends: DaySends,
  outreachBar: OutreachGoal,
): { label: string; progress: SendProgress }[] {
  if (!("outreach" in sends)) {
    return (Object.keys(TARGET_LABELS) as (keyof TargetSends)[]).map(
      (key) => ({ label: TARGET_LABELS[key], progress: sends[key] }),
    );
  }
  const unit = outreachGoalUnit(outreachBar);
  const outreach = {
    label: unit.charAt(0).toUpperCase() + unit.slice(1),
    progress: sends.outreach,
  };
  if (outreachBar.kind === "touches") {
    return [outreach];
  }
  return [
    outreach,
    { label: TOUCH_LABELS.firstTouches, progress: sends.firstTouches },
    { label: TOUCH_LABELS.secondTouches, progress: sends.secondTouches },
    { label: "Replies", progress: sends.replies },
  ];
}

/** "06:05" -> "6:05". */
export function formatClock(clock: string): string {
  return clock.replace(/^0/, "");
}

export function formatLateness(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 60)}h ${rest}m`;
}

// "overdue" is a waiting day the viewer's clock already knows is past its deadline.
export type ClockInView = ClockInMark["status"] | "overdue";

export function clockInView(mark: ClockInMark, pastClockIn = false): ClockInView {
  return mark.status === "waiting" && pastClockIn ? "overdue" : mark.status;
}

/** Short chip text for a day's clock-in. */
export function clockInLabel(mark: ClockInMark, pastClockIn = false): string {
  switch (clockInView(mark, pastClockIn)) {
    case "on_time":
      return `In ${formatClock(mark.arrivedAt ?? "")}`;
    case "late":
      return `Late +${formatLateness(mark.minutesLate)}`;
    case "no_show":
      return "No-show";
    case "overdue":
      return `Late · not in`;
    default:
      return `Due ${formatClock(mark.due)}`;
  }
}

/** Full sentence for the day report and screen readers. */
export function clockInSentence(mark: ClockInMark): string {
  switch (mark.status) {
    case "on_time":
      return `clocked in ${formatClock(mark.arrivedAt ?? "")}, on time`;
    case "late":
      return `clocked in ${formatClock(mark.arrivedAt ?? "")}, ${formatLateness(mark.minutesLate)} late, ${mark.offense ? "offense" : "let slide"}`;
    case "no_show":
      return "no clock-in, no-show offense";
    default:
      return `not clocked in yet, due ${formatClock(mark.due)}`;
  }
}

// Green on time, amber for a late clock-in the allowance covers, rose for an
// offense, hollow while today still waits.
export function clockInTone(mark: ClockInMark, pastClockIn = false): { dot: string; text: string; chip: string } {
  const view = clockInView(mark, pastClockIn);
  if (view === "on_time") {
    return { dot: "bg-emerald-400", text: "text-emerald-300", chip: "border-emerald-400/25 bg-emerald-400/10" };
  }
  if (view === "late" && !mark.offense) {
    return { dot: "bg-amber-300", text: "text-amber-200", chip: "border-amber-300/25 bg-amber-300/10" };
  }
  if (view === "waiting") {
    return { dot: "border border-zinc-500 bg-transparent", text: "text-zinc-400", chip: "border-white/[0.08] bg-white/[0.03]" };
  }
  return { dot: "bg-rose-400", text: "text-rose-300", chip: "border-rose-400/30 bg-rose-400/10" };
}
