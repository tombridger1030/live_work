import {
  readManualCounts,
  newTouches,
  type ManualCounts,
} from "@/lib/ledger-fields";
import {
  buildOutreachFunnel,
  dueToday,
  splitStartDay,
  type DueToday,
  type OutreachFunnel,
} from "@/lib/outreach-funnel";
import {
  catchUpBar,
  dailyHoursBar,
  countsEmails,
  dailyOutreachBar,
  isWeekday,
  outreachProgress,
  outreachRequirement,
  outreachTally,
  type OutreachGoal,
  type OutreachTally,
} from "@/lib/outreach-pace";
import {
  captureIntervalMinutes,
  shiftDay,
  weekStartForDay,
} from "@/lib/time";
import {
  hoursPaceForGoal,
  type HoursPace,
  type HoursPaceContext,
} from "@/lib/hours-pace";
import { markClockIns, type ClockInMark, type ClockInRecord } from "@/lib/clock-in";
import type { LedgerEntry, WeeklyGoal } from "@/lib/types";
import { outreachGoalOf, storedWeeklyGoal } from "@/lib/weekly-goal";

// The Ledger: a recent, week-grouped history (Monday → Sunday) with weekly
// targets. We only build the weeks that actually contain elapsed days, capped to
// the most recent quarter, never a year of empty cells.
export const LEDGER_WEEKS = 13; // ~a quarter of recent history, board fits one screen

// The bar that applies until the first weekly goal is saved. Every later week
// resolves its own effective-dated goal instead, so these are a starting point,
// never a live target.
export const WEEKLY_REACHOUT_TARGET = 250;
export const WEEKLY_HOURS_TARGET = 70;
const WEEKLY_HOURS_TARGET_FROM_WEEK = "2026-11-02";

// The owner's outreach targets (2026-11-14): "cold emails (goal is 300/day),
// linkedin requests = 50 x 5 (250/week), linkedin follow ups = every single
// one within 24hrs of accepting, warm reach outs = 25/day". They apply from this
// week on whatever goal is saved; earlier weeks keep the goals they had. The
// follow-ups have no number of their own: each accept is owed one the next day
// (`dueToday` in lib/outreach-funnel.ts).
const OUTREACH_TARGETS_FROM_WEEK = "2026-11-16";
const DAILY_COLD_EMAILS = 300;
const WEEKLY_CONNECTION_REQUESTS = 250;
const DAILY_WARM_REACHOUTS = 25;
const OUTREACH_TARGETS: OutreachGoal = {
  kind: "targets",
  emails: DAILY_COLD_EMAILS * 7,
  connectionRequests: WEEKLY_CONNECTION_REQUESTS,
  warmReachouts: DAILY_WARM_REACHOUTS * 7,
};

export type WeeklyTargets = {
  outreach: OutreachGoal;
  hours: number;
};

/**
 * One day's bars, each its catch-up share of its own week's goal (see
 * `catchUpBar` in lib/outreach-pace.ts): outreach in whole messages, planned
 * Monday to Friday, hours in tenths, planned on every day with Sunday at half
 * and capped on a weekend at what one day could count then (`CATCH_UP_WEEKEND_HOURS_CAP`, 15).
 * A weekday is scored against them (`LedgerDay.targets`); a weekend only shows
 * them as what is left to catch up (`LedgerDay.catchUp`) and is never scored.
 */
export type DailyTargets = {
  outreach: OutreachGoal;
  hours: number;
};

/** Hand-entered fields a day can be patched with: every count, plus the legacy flag. */
export type LedgerDayPatch = Partial<ManualCounts> & { featureDone?: boolean };

const DEFAULT_WEEKLY_TARGETS: WeeklyTargets = {
  outreach: { kind: "touches", touches: WEEKLY_REACHOUT_TARGET },
  hours: WEEKLY_HOURS_TARGET,
};

const monthDayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});
const weekdayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
});
const monthFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
});

export type DayState = "past" | "today" | "future";

export type LedgerDay = ManualCounts & {
  day: string;
  index: number;
  label: string; // "Jun 15"
  dayOfMonth: number; // 15
  weekdayLabel: string; // "Mon"
  monthKey: string; // "2026-06", for month-boundary outlines
  monthLabel: string; // "Jun"
  inRange: boolean; // a real elapsed day inside the data window (vs an alignment pad)
  state: DayState;
  hours: number; // at the desk, from captures; the hours input the mirror rebuilds from (creditedHours is derived)
  creditedHours: number; // what counts toward bars and score: desk hours plus credited away time
  featureDone: boolean; // Legacy stored data only; never contributes to activity.
  commits: number;
  merges: number;
  targets: DailyTargets | null; // this day's share of its week's goal; null only on weekends before Nov 2
  catchUp: DailyTargets | null; // elapsed weekends only: this day's share of what is left, never scored; null otherwise
  due: DueToday | null; // follow-ups and answers this day owes; null before the split
  sends: DaySends | null; // what the goals share is earned from; null on weekends
  dailyValue: number | null; // null only on weekends before Nov 2, which were never scored
  scoreParts: ScoreParts | null; // goals (of 70) + hours (of 30) = dailyValue; null on weekends
  hoursPace?: HoursPace; // live only; historical dates always use their full goal
  weekendPlan?: WeekendPlanDay[]; // today only, Monday to Saturday: see `weekendPlan`
  active: boolean;
  clockIn: ClockInMark | null; // null before the clock-in rule started, on padding, and in the future
};

/** One weekend day's catch-up bars, as planned from an earlier day of its week. */
export type WeekendPlanDay = {
  day: string;
  weekdayLabel: string; // "Sat" or "Sun", formatted like LedgerDay.weekdayLabel
  bars: DailyTargets;
};

export type LedgerWeek = {
  weekStart: string;
  weekEnd: string;
  label: string;
  counts: ManualCounts; // every manual count summed over the week's elapsed days
  touches: number; // new-prospect touches: unsplit touches + emails + connection requests
  creditedHours: number; // summed day creditedHours: desk plus credited away time
  commits: number;
  merges: number;
  goal: WeeklyTargets; // the goal this week is measured against
  outreachPct: number;
  hoursPct: number;
  scoreParts: ScoreParts; // goals (of 70) + hours (of 30) = baseValue
  baseValue: number; // 0 to 100: goals plus hours, before the email bonus
  emailBonus: number; // 0 to EMAIL_BONUS_MAX_POINTS
  weeklyValue: number; // baseValue + emailBonus, 0 to 100 + EMAIL_BONUS_MAX_POINTS
  days: LedgerDay[];
};

export type LedgerData = {
  hoursPaceContext?: HoursPaceContext; // transient server input, retained by optimistic rebuilds
  startDay: string;
  endDay: string;
  today: string;
  todayIndex: number | null;
  days: LedgerDay[];
  weeks: LedgerWeek[];
  dailyChart: {
    day: string;
    label: string;
    dailyValue: number;
    scoreParts: ScoreParts; // goals + hours = dailyValue
    sends: DaySends; // what the goals part was earned against, from the day's own bars
    outreachBar: OutreachGoal; // the day's own outreach bar, which names `sends.outreach`
    creditedHours: number;
    hoursTarget: number; // the day's hours bar, from its own week's goal
    hoursPace?: HoursPace;
    weekAverage: number | null; // last five final weekday scores; live today uses its predecessors
  }[];
  weeklyChart: { weekStart: string; label: string; weeklyValue: number }[];
  funnel: OutreachFunnel;
  clockIn: ClockInRecord;
  totals: {
    daysElapsed: number;
    activeDays: number;
    activeDayStreak: number;
    touchesSum: number;
    hoursSum: number; // credited hours
  };
};

export function dayRange(startDay: string, endDay: string): string[] {
  const out: string[] = [];
  const day = new Date(`${startDay}T12:00:00Z`);
  const end = new Date(`${endDay}T12:00:00Z`);
  while (day <= end) {
    out.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return out;
}

export function hoursFromPresent(present: number): number {
  return Math.round(((present * captureIntervalMinutes) / 60) * 10) / 10;
}

function hoursProgress(hours: number, target: number): number {
  return target > 0 ? Math.min(1, hours / target) : 1;
}

// Time away from the desk is logged by hand and assumed to be lower quality
// than camera-verified desk time (owner decision, 2026-10-13), so it counts
// at half.
export const AWAY_HOURS_CREDIT = 0.5;

/**
 * Hours that count toward a day's hours bar and the weekly hours goal.
 *
 * @param deskHours hours at the desk from captures, finite and >= 0
 * @param awayMinutes hand-logged minutes worked away from the desk, >= 0
 * @returns deskHours + AWAY_HOURS_CREDIT x awayMinutes / 60 (180 away minutes
 *   credit 1.5 hours). Unrounded, so a day with no away time scores exactly
 *   on its desk hours; displays and week totals round.
 */
export function creditedHours(deskHours: number, awayMinutes: number): number {
  return deskHours + (AWAY_HOURS_CREDIT * awayMinutes) / 60;
}

// The activity score's split: finishing every send the day requires earns the
// goals share, and the day's hours earn the rest. Single source of the weights.
export const GOALS_POINTS = 70;
export const HOURS_POINTS = 30;

// The owner's split from this day on (2026-11-04). Days before it keep the score
// they earned: scores are derived, and history is never re-graded.
const OUTREACH_CODE_HOURS_FROM_DAY = "2026-11-02";
const OUTREACH_POINTS = 50;
const CODE_POINTS = 20;

/** The points each part of a score is worth on a given day. */
export function scoreWeights(day: string): { goals: number; code: number; hours: number } {
  return day >= OUTREACH_CODE_HOURS_FROM_DAY
    ? { goals: OUTREACH_POINTS, code: CODE_POINTS, hours: HOURS_POINTS }
    : { goals: GOALS_POINTS, code: 0, hours: HOURS_POINTS };
}

// Emails are bonus on a week whose goal asks for none: this many points per
// email, up to EMAIL_BONUS_MAX_POINTS on top of the week's 100.
export const EMAIL_BONUS_POINTS_PER_EMAIL = 1;
export const EMAIL_BONUS_MAX_POINTS = 10;

/** A weekday's score in its two whole-number parts; they always add up to the total. */
export type ScoreParts = { goals: number; hours: number; code?: number };

/** A score's total. `code` is absent on days before code earned points. */
export function scoreTotal(parts: ScoreParts): number {
  return parts.goals + (parts.code ?? 0) + parts.hours;
}

/** One kind of send a weekday requires. Invariant: 0 <= done <= required. */
export type SendProgress = { required: number; done: number };

/**
 * The sends a day's goals share was earned from before Nov 16, 2026, in the
 * owner's terms (decision 2026-10-14). Each kind is capped at its own number,
 * so extra sends of one kind never cover another:
 * - outreach: new prospects against the day's outreach bar. Connection
 *   requests, plus emails only in a week whose goal still asks for them, or
 *   combined touches before the channel split. `outreachGoalUnit` names it.
 * - firstTouches: first LinkedIn messages owed to people who accepted.
 * - secondTouches: LinkedIn follow-ups owed to first messages with no reply
 *   (`dueToday` in lib/outreach-funnel.ts owns when one falls due).
 * - replies: answers owed to prospects who replied, email and LinkedIn.
 * Email follow-ups are a to-do, never a goal.
 */
export type ChannelSends = {
  outreach: SendProgress;
  firstTouches: SendProgress;
  secondTouches: SendProgress;
  replies: SendProgress;
};

/**
 * The owner's four outreach targets, from Nov 16, 2026. Each is scored on its
 * own and they count equally, so 300 emails never outweigh 50 requests:
 * - emails: cold emails against the day's bar (300).
 * - connectionRequests: LinkedIn requests against the day's catch-up bar (50
 *   a weekday while on pace).
 * - acceptFollowUps: a LinkedIn message to every accept, owed the day after it.
 * - warmReachouts: against the day's bar (25).
 */
export type TargetSends = {
  emails: SendProgress;
  connectionRequests: SendProgress;
  acceptFollowUps: SendProgress;
  warmReachouts: SendProgress;
};

/** A day's sends: the owner's four targets from Nov 16, 2026, channel sends before. */
export type DaySends = ChannelSends | TargetSends;

function owed(sent: number, due: number): SendProgress {
  return { required: due, done: Math.min(sent, due) };
}

/**
 * What a day requires against its own outreach bar and what it owes
 * (`due`; null before the split, when nothing is owed), and how much of each
 * is done.
 */
export function daySends(
  counts: ManualCounts,
  outreachBar: OutreachGoal,
  due: DueToday | null,
): DaySends {
  const acceptFollowUps = owed(
    counts.linkedinMessages,
    due?.linkedinMessages ?? 0,
  );
  if (outreachBar.kind === "targets") {
    return {
      emails: owed(counts.emailsSent, outreachBar.emails),
      connectionRequests: owed(
        counts.connectionRequests,
        outreachBar.connectionRequests,
      ),
      acceptFollowUps,
      warmReachouts: owed(counts.warmReachouts, outreachBar.warmReachouts),
    };
  }
  const emailAnswers = owed(
    counts.emailRepliesAnswered,
    due?.emailRepliesAnswered ?? 0,
  );
  const linkedinAnswers = owed(
    counts.linkedinRepliesAnswered,
    due?.linkedinRepliesAnswered ?? 0,
  );
  return {
    outreach: outreachRequirement(outreachTally(counts), outreachBar),
    firstTouches: acceptFollowUps,
    secondTouches: owed(counts.linkedinFollowUps, due?.linkedinFollowUps ?? 0),
    replies: {
      required: emailAnswers.required + linkedinAnswers.required,
      done: emailAnswers.done + linkedinAnswers.done,
    },
  };
}

/**
 * New prospects a day asks for and has sent, pooled across channels: what the
 * Telegram pace ladder counts. Follow-ups and answers are not new prospects.
 */
export function newOutreachSends(sends: DaySends): SendProgress {
  if ("outreach" in sends) {
    return sends.outreach;
  }
  const fresh = [sends.emails, sends.connectionRequests, sends.warmReachouts];
  return {
    required: fresh.reduce((sum, send) => sum + send.required, 0),
    done: fresh.reduce((sum, send) => sum + send.done, 0),
  };
}

/**
 * Scores a weekday 0-100 against that day's own bars.
 *
 * Goals (70 points): from Nov 16, 2026 the mean of the four targets' shares,
 * each capped at its own number. Before then, the share of every send in
 * `daySends` that is done (outreach, 1st touches, 2nd touches, and replies
 * owed, each capped at its own number, pooled).
 * Nothing required (ahead of pace, nothing owed) counts as done.
 * Hours (30 points): `hours` (credited hours) against the day's hours bar,
 * capped.
 *
 * Weekends are never scored. Outputs (accepts, replies received, meetings)
 * and bonus emails never touch a day's score; this does not measure code
 * velocity.
 */
export function dailyScore(
  counts: ManualCounts,
  hours: number,
  targets: DailyTargets,
  due: DueToday | null,
): ScoreParts {
  return scoreSends(
    daySends(counts, targets.outreach, due),
    hours,
    targets.hours,
  );
}

// `dailyScore` from sends already worked out, so the score and the sends a
// day report shows come from one computation.
function scoreSends(
  sends: DaySends,
  hours: number,
  hoursBar: number,
  pace?: HoursPace,
  // From the split on, code is yes or no: any merged PR earns all its points, so
  // 2 PRs and 67 PRs score the same.
  code?: { day: string; merges: number },
): ScoreParts {
  const share = ({ required, done }: SendProgress) =>
    required > 0 ? done / required : 1;
  const kinds: SendProgress[] = Object.values(sends);
  const goalsPct =
    "outreach" in sends
      ? share({
          required: kinds.reduce((sum, send) => sum + send.required, 0),
          done: kinds.reduce((sum, send) => sum + send.done, 0),
        })
      : kinds.reduce((sum, send) => sum + share(send), 0) / kinds.length;
  const weights = code ? scoreWeights(code.day) : { goals: GOALS_POINTS, code: 0, hours: HOURS_POINTS };
  return {
    goals: Math.round(weights.goals * goalsPct),
    ...(weights.code > 0 ? { code: code && code.merges > 0 ? weights.code : 0 } : {}),
    hours: Math.round(
      weights.hours * (pace?.progress ?? hoursProgress(hours, hoursBar)),
    ),
  };
}

/** A weekday's total score: the sum of its `dailyScore` parts. */
export function dailyValue(
  counts: ManualCounts,
  hours: number,
  targets: DailyTargets,
  due: DueToday | null,
): number {
  const parts = dailyScore(counts, hours, targets, due);
  return parts.goals + parts.hours;
}

/**
 * Resolves the latest effective-dated goal at or before a Monday week start.
 * The default applies until the first saved goal; input order is irrelevant.
 */
export function resolveWeeklyGoal(
  weekStart: string,
  goals: WeeklyGoal[],
): WeeklyTargets {
  let resolved = DEFAULT_WEEKLY_TARGETS;
  let latestWeekStart: string | null = null;
  for (const goal of goals) {
    if (
      goal.weekStart <= weekStart &&
      (latestWeekStart === null || goal.weekStart > latestWeekStart)
    ) {
      resolved = {
        outreach: outreachGoalOf(goal, weekStart),
        hours: goal.hours,
      };
      latestWeekStart = goal.weekStart;
    }
  }
  if (weekStart >= OUTREACH_TARGETS_FROM_WEEK) {
    return { outreach: OUTREACH_TARGETS, hours: WEEKLY_HOURS_TARGET };
  }
  // The owner decided 70 hours. It applies from this week on with no re-saving,
  // whatever an older saved goal or a published copy still says about hours.
  if (weekStart >= WEEKLY_HOURS_TARGET_FROM_WEEK) {
    return { ...resolved, hours: WEEKLY_HOURS_TARGET };
  }
  return resolved;
}

/**
 * Capped weekly progress, split like a weekday (goals 70, hours 30), plus the
 * email bonus. At week level the goals share is new outreach against the
 * weekly goal; 1st touches, 2nd touches, and replies are judged day by day,
 * where their due counts exist. A goal that asks for no emails earns
 * EMAIL_BONUS_POINTS_PER_EMAIL per email sent, up to EMAIL_BONUS_MAX_POINTS:
 * `baseValue` runs 0 to 100 and `weeklyValue` (base plus bonus) 0 to 110.
 *
 * @param hours credited hours for the week
 */
export function weeklyProgress(
  tally: OutreachTally,
  hours: number,
  targets: WeeklyTargets = DEFAULT_WEEKLY_TARGETS,
  // From the split on, code earns its points by the share of the week's seven
  // days with a merged PR.
  code?: { weekStart: string; daysWithMerge: number },
) {
  const outreachPct = outreachProgress(tally, targets.outreach);
  const hoursPct = hoursProgress(hours, targets.hours);
  const emailBonus = countsEmails(targets.outreach)
    ? 0
    : Math.min(
        EMAIL_BONUS_MAX_POINTS,
        EMAIL_BONUS_POINTS_PER_EMAIL * tally.emails,
      );
  const weights = code ? scoreWeights(code.weekStart) : { goals: GOALS_POINTS, code: 0, hours: HOURS_POINTS };
  const scoreParts: ScoreParts = {
    goals: Math.round(weights.goals * outreachPct),
    ...(weights.code > 0 && code ? { code: Math.round((weights.code * Math.min(7, code.daysWithMerge)) / 7) } : {}),
    hours: Math.round(weights.hours * hoursPct),
  };
  const baseValue = scoreTotal(scoreParts);
  return {
    outreachPct,
    hoursPct,
    scoreParts,
    baseValue,
    emailBonus,
    weeklyValue: baseValue + emailBonus,
  };
}

/**
 * Consecutive active days ending today (or yesterday, while today is still
 * empty). An idle rest day (a weekend) is skipped rather than breaking the
 * run; a worked one counts like any other active day.
 */
export function activeDayStreak(
  days: { state: DayState; active: boolean; restDay: boolean }[],
): number {
  const elapsed = days.filter((day) => day.state !== "future");
  let index = elapsed.length - 1;
  if (
    index >= 0 &&
    elapsed[index].state === "today" &&
    !elapsed[index].active
  ) {
    index -= 1;
  }
  let streak = 0;
  for (; index >= 0; index -= 1) {
    const day = elapsed[index];
    if (day.active) {
      streak += 1;
    } else if (!day.restDay) {
      break;
    }
  }
  return streak;
}

// A day is active when the owner did something they control: worked hours,
// touched a new prospect, followed up, or answered a reply. Replies received
// and meetings are outcomes.
function isActiveDay(counts: ManualCounts, hours: number): boolean {
  return (
    hours > 0 ||
    newTouches(counts) > 0 ||
    counts.emailFollowUps +
      counts.linkedinMessages +
      counts.linkedinFollowUps +
      counts.followUpsSent +
      counts.emailRepliesAnswered +
      counts.linkedinRepliesAnswered >
      0
  );
}

function addTally(left: OutreachTally, right: OutreachTally): OutreachTally {
  return {
    touches: left.touches + right.touches,
    emails: left.emails + right.emails,
    connectionRequests: left.connectionRequests + right.connectionRequests,
    warmReachouts: left.warmReachouts + right.warmReachouts,
  };
}

const ZERO_TALLY: OutreachTally = {
  touches: 0,
  emails: 0,
  connectionRequests: 0,
  warmReachouts: 0,
};

/**
 * What one day could count while catch-up bars were in use (before 2026-11-02): the
 * 8am-11pm window those weeks had. Frozen so the 6am-midnight day doesn't rewrite them.
 */
const CATCH_UP_WEEKEND_HOURS_CAP = 15;

// One day's bars against its week's goal, given what earlier days logged. A
// weekend's hours stop at what one day can count (owner, 2026-10-24), so a
// week too far behind ends short instead of asking the impossible.
function dayBars(
  weekly: WeeklyTargets,
  loggedEarlier: OutreachTally,
  hoursEarlier: number,
  day: string,
  bestDayEarlier: number,
): DailyTargets {
  const outreach = dailyOutreachBar(weekly.outreach, loggedEarlier, day);
  if (day >= OUTREACH_CODE_HOURS_FROM_DAY) {
    return { outreach, hours: dailyHoursBar(weekly.hours, day, bestDayEarlier) };
  }
  const hours = catchUpBar(weekly.hours, hoursEarlier, day, {
    decimals: 1,
    plan: "week",
  });
  return {
    outreach,
    hours: isWeekday(day) ? hours : Math.min(hours, CATCH_UP_WEEKEND_HOURS_CAP),
  };
}

// A day's tally raised to at least its bar in every unit the bar counts.
function atLeastBar(tally: OutreachTally, bar: OutreachGoal): OutreachTally {
  if (bar.kind === "touches") {
    return { ...tally, touches: Math.max(tally.touches, bar.touches) };
  }
  const emails = Math.max(tally.emails, bar.emails);
  const connectionRequests = Math.max(
    tally.connectionRequests,
    bar.connectionRequests,
  );
  const warmReachouts =
    bar.kind === "targets"
      ? Math.max(tally.warmReachouts, bar.warmReachouts)
      : tally.warmReachouts;
  return {
    touches:
      tally.touches +
      (emails - tally.emails) +
      (connectionRequests - tally.connectionRequests) +
      (warmReachouts - tally.warmReachouts),
    emails,
    connectionRequests,
    warmReachouts,
  };
}

/**
 * The weekend's catch-up bars as planned from `today`, so a Friday can see
 * what Saturday and Sunday will ask: owner, 2026-10-23, "i need to know how
 * much to do on the weekend". Assumes today ends at least at its own bars
 * (more sent today lowers the plan, never raises it) and every later day hits
 * its bar exactly, through the same `catchUpBar` rule the days themselves use.
 *
 * @param todayLogged / todayHours what today has logged so far
 * @returns the Saturday and Sunday after `today`, or only Sunday when today is
 *   Saturday; empty on Sunday.
 */
function weekendPlan(
  weekly: WeeklyTargets,
  loggedEarlier: OutreachTally,
  hoursEarlier: number,
  today: string,
  todayBars: DailyTargets,
  todayLogged: OutreachTally,
  todayHours: number,
  bestDayEarlier: number,
): WeekendPlanDay[] {
  let logged = addTally(
    loggedEarlier,
    atLeastBar(todayLogged, todayBars.outreach),
  );
  let hours = hoursEarlier + Math.max(todayHours, todayBars.hours);
  const plan: WeekendPlanDay[] = [];
  for (
    let day = shiftDay(today, 1);
    weekStartForDay(day) === weekStartForDay(today);
    day = shiftDay(day, 1)
  ) {
    const bars = dayBars(weekly, logged, hours, day, bestDayEarlier);
    if (!isWeekday(day)) {
      plan.push({
        day,
        weekdayLabel: weekdayFormat.format(new Date(`${day}T12:00:00Z`)),
        bars,
      });
    }
    logged = addTally(logged, atLeastBar(ZERO_TALLY, bars.outreach));
    hours += bars.hours;
  }
  return plan;
}

/**
 * Builds the whole ledger from stored facts: day bars, scores, week totals,
 * charts, streaks, follow-ups due, and the outreach pipeline.
 *
 * Preconditions: `days` is ascending and contiguous; `today` and `rangeStart`
 * are day keys. Days outside [rangeStart, today] are alignment padding and
 * carry no counts. Postcondition: every derived value comes from this one
 * function, so the board, the day report, the overlay, and the Telegram ladder
 * cannot disagree.
 * Optional live pace must identify `today`; it changes only today's hours
 * points, never stored facts, past scores, catch-up goals, or weekly progress.
 */
export function assembleLedger(
  days: string[],
  entries: Map<string, LedgerEntry>,
  hoursByDay: Map<string, number>,
  today: string,
  rangeStart: string,
  weeklyGoals: WeeklyGoal[] = [],
  hoursPaceContext?: HoursPaceContext,
  arrivals: Map<string, string | null> = new Map(),
  dues: Map<string, string> = new Map(),
): LedgerData {
  if (hoursPaceContext && hoursPaceContext.day !== today) {
    throw new Error(
      "Hours pace context must belong to the ledger's current day",
    );
  }
  const startDay = days[0];
  const endDay = days[days.length - 1];
  const clockIns = markClockIns(
    days.map((day) => ({ day, inRange: day >= rangeStart && day <= today })),
    arrivals,
    today,
    dues,
  );

  // One goal lookup per week, reused by that week's day bars and by its own
  // totals, so a day can never be scored against a different bar than the week
  // it sits inside. Keyed by real Monday, which is what resolveWeeklyGoal
  // expects and what makes a later week's goal unable to reach backwards.
  const weeklyByWeekStart = new Map<string, WeeklyTargets>();
  const weeklyTargetsFor = (day: string): WeeklyTargets => {
    const weekStart = weekStartForDay(day);
    const cached = weeklyByWeekStart.get(weekStart);
    if (cached) {
      return cached;
    }
    const resolved = resolveWeeklyGoal(weekStart, weeklyGoals);
    weeklyByWeekStart.set(weekStart, resolved);
    return resolved;
  };

  // A real elapsed day inside the data window. Days before the first data point
  // or after today are only alignment padding for the Monday grid.
  const facts = days.map((day) => {
    const inRange = day >= rangeStart && day <= today;
    const entry = inRange ? entries.get(day) : undefined;
    return { day, inRange, entry, ...readManualCounts(entry ?? {}) };
  });
  const splitStart = splitStartDay(facts);

  let loggedEarlier = ZERO_TALLY;
  let hoursEarlier = 0;
  let bestDayEarlier = 0;
  let tallyWeek: string | null = null;
  const ledgerDays: LedgerDay[] = facts.map((fact, position) => {
    const { day, inRange, entry } = fact;
    const at = new Date(`${day}T12:00:00Z`);
    const state: DayState =
      day < today ? "past" : day === today ? "today" : "future";
    const weekStart = weekStartForDay(day);
    if (weekStart !== tallyWeek) {
      tallyWeek = weekStart;
      loggedEarlier = ZERO_TALLY;
      hoursEarlier = 0;
    }
    const counts = readManualCounts(fact);
    const hours = inRange ? (hoursByDay.get(day) ?? 0) : 0;
    const credited = creditedHours(hours, counts.awayMinutes);
    const weekly = weeklyTargetsFor(day);
    const bars = dayBars(weekly, loggedEarlier, hoursEarlier, day, bestDayEarlier);
    // Every day counts from the split on: no days off, just short weekends.
    const targets = isWeekday(day) || day >= OUTREACH_CODE_HOURS_FROM_DAY ? bars : null;
    const tally = outreachTally(counts);
    const plan =
      state === "today" && inRange
        ? weekendPlan(
            weekly,
            loggedEarlier,
            hoursEarlier,
            day,
            bars,
            tally,
            credited,
            bestDayEarlier,
          )
        : [];
    loggedEarlier = addTally(loggedEarlier, tally);
    hoursEarlier += credited;
    bestDayEarlier = Math.max(bestDayEarlier, credited);
    const due = inRange ? dueToday(facts, position, splitStart) : null;
    // Padding days inside a week (before the data, or after today) have bars
    // but nothing logged: no sends, and a zero score.
    const sends =
      targets !== null && inRange
        ? daySends(counts, targets.outreach, due)
        : null;
    const hoursPace =
      hoursPaceContext && state === "today" && inRange && targets
        ? hoursPaceForGoal(hoursPaceContext, credited, targets.hours)
        : undefined;
    const scoreParts: ScoreParts | null =
      targets === null
        ? null
        : sends === null
          ? { goals: 0, hours: 0, ...(scoreWeights(day).code > 0 ? { code: 0 } : {}) }
          : scoreSends(sends, credited, targets.hours, hoursPace, { day, merges: entry?.merges ?? 0 });
    return {
      ...counts,
      day,
      index: position + 1,
      label: monthDayFormat.format(at),
      dayOfMonth: at.getUTCDate(),
      weekdayLabel: weekdayFormat.format(at),
      monthKey: day.slice(0, 7),
      monthLabel: monthFormat.format(at),
      inRange,
      state,
      hours,
      creditedHours: credited,
      ...(hoursPace ? { hoursPace } : {}),
      ...(plan.length > 0 ? { weekendPlan: plan } : {}),
      featureDone: entry?.featureDone ?? false,
      commits: entry?.commits ?? 0,
      merges: entry?.merges ?? 0,
      targets,
      catchUp: targets === null && inRange ? bars : null,
      due,
      sends,
      dailyValue:
        scoreParts === null ? null : scoreTotal(scoreParts),
      scoreParts,
      active: inRange && isActiveDay(counts, credited),
      clockIn: clockIns.marks.get(day) ?? null,
    };
  });

  // Build weeks Monday → Sunday: a new week begins on each Monday.
  const weeks: LedgerWeek[] = [];
  let currentWeek: LedgerDay[] = [];
  for (const day of ledgerDays) {
    const dow = new Date(`${day.day}T12:00:00Z`).getUTCDay();
    if (dow === 1 && currentWeek.length > 0) {
      weeks.push(buildWeek(currentWeek, weeklyTargetsFor(currentWeek[0].day)));
      currentWeek = [];
    }
    currentWeek.push(day);
  }
  if (currentWeek.length > 0) {
    weeks.push(buildWeek(currentWeek, weeklyTargetsFor(currentWeek[0].day)));
  }

  const elapsedDays = ledgerDays.filter((d) => d.inRange);

  // Scored days are in-range weekdays; weekends are extra work and never scored.
  const scoredDays = elapsedDays.flatMap((day) =>
    day.dailyValue === null ||
    day.scoreParts === null ||
    day.sends === null ||
    day.targets === null
      ? []
      : [
          {
            ...day,
            dailyValue: day.dailyValue,
            scoreParts: day.scoreParts,
            sends: day.sends,
            outreachBar: day.targets.outreach,
            hoursTarget: day.targets.hours,
          },
        ],
  );

  // Daily chart: every scored weekday + the average of the last five (one week).
  const dailyChart = scoredDays.map((d, i) => {
    let weekAverage: number | null = null;
    const completed =
      hoursPaceContext && d.state === "today"
        ? scoredDays.slice(0, i)
        : scoredDays.slice(0, i + 1);
    if (completed.length >= 5) {
      const window = completed.slice(-5);
      weekAverage = Math.round(
        window.reduce((sum, w) => sum + w.dailyValue, 0) / 5,
      );
    }
    return {
      day: d.day,
      label: d.label,
      dailyValue: d.dailyValue,
      scoreParts: d.scoreParts,
      sends: d.sends,
      outreachBar: d.outreachBar,
      creditedHours: d.creditedHours,
      hoursTarget: d.hoursTarget,
      ...(d.hoursPace ? { hoursPace: d.hoursPace } : {}),
      weekAverage,
    };
  });

  const weeklyChart = weeks
    .filter((w) => w.days.some((d) => d.inRange))
    .map((w) => ({
      weekStart: w.weekStart,
      label: w.label,
      weeklyValue: w.weeklyValue,
    }));

  const todayDay = ledgerDays.find((d) => d.day === today) ?? null;
  const totals = {
    daysElapsed: elapsedDays.length,
    activeDays: elapsedDays.filter((d) => d.active).length,
    activeDayStreak: activeDayStreak(
      elapsedDays.map((d) => ({
        state: d.state,
        active: d.active,
        restDay: d.targets === null,
      })),
    ),
    touchesSum: elapsedDays.reduce((sum, d) => sum + newTouches(d), 0),
    hoursSum: sumHours(elapsedDays),
  };

  return {
    ...(hoursPaceContext ? { hoursPaceContext } : {}),
    startDay,
    endDay,
    today,
    todayIndex: todayDay?.index ?? null,
    days: ledgerDays,
    weeks,
    dailyChart,
    weeklyChart,
    funnel: buildOutreachFunnel(facts, today),
    clockIn: clockIns.record,
    totals,
  };
}

/** What each marked day knew about its clock-in, so a rebuilt Ledger keeps its marks. */
export function ledgerArrivals(days: LedgerDay[]): Map<string, string | null> {
  return new Map(
    days.flatMap((day) => (day.clockIn ? [[day.day, day.clockIn.arrivedAt] as const] : [])),
  );
}

/** The deadline each marked day was held to, so a rebuilt Ledger keeps it without the Plan. */
export function ledgerDues(days: LedgerDay[]): Map<string, string> {
  return new Map(days.flatMap((day) => (day.clockIn ? [[day.day, day.clockIn.due] as const] : [])));
}

// Credited hours over some days, to a tenth of an hour.
function sumHours(days: LedgerDay[]): number {
  return (
    Math.round(days.reduce((sum, d) => sum + d.creditedHours, 0) * 10) / 10
  );
}

function buildWeek(weekDays: LedgerDay[], goal: WeeklyTargets): LedgerWeek {
  const elapsedDays = weekDays.filter((d) => d.inRange);
  const counts = readManualCounts({});
  for (const day of elapsedDays) {
    for (const field of Object.keys(counts) as (keyof ManualCounts)[]) {
      counts[field] += day[field];
    }
  }
  const credited = sumHours(elapsedDays);
  const commits = elapsedDays.reduce((sum, d) => sum + d.commits, 0);
  const merges = elapsedDays.reduce((sum, d) => sum + d.merges, 0);
  const startLabel = weekDays[0].label;
  const endLabel = weekDays[weekDays.length - 1].label;
  const progress = weeklyProgress(outreachTally(counts), credited, goal, {
    weekStart: weekDays[0].day,
    daysWithMerge: elapsedDays.filter((d) => d.merges > 0).length,
  });
  return {
    weekStart: weekDays[0].day,
    weekEnd: weekDays[weekDays.length - 1].day,
    label: `${startLabel}–${endLabel}`,
    counts,
    touches: newTouches(counts),
    creditedHours: credited,
    commits,
    merges,
    goal,
    ...progress,
    days: weekDays,
  };
}

/** The stored facts of one assembled day, as an entry `assembleLedger` accepts. */
export function ledgerEntryFromDay(day: LedgerDay): LedgerEntry {
  return {
    ...readManualCounts(day),
    day: day.day,
    featureDone: day.featureDone,
    commits: day.commits,
    merges: day.merges,
  };
}

/** The goal each assembled week was measured against, in stored form. */
export function ledgerWeeklyGoals(data: LedgerData): WeeklyGoal[] {
  return data.weeks.map((week) =>
    storedWeeklyGoal(week.weekStart, week.goal.outreach, week.goal.hours),
  );
}

/**
 * Rebuilds a ledger from its own stored facts plus per-day patches, through
 * `assembleLedger`. The deployed overlay and the day report's unsaved drafts
 * both use this one path, so a draft and a saved value can never score
 * differently. Patches for days outside the data window are ignored; capture
 * fields (hours, commits, merges) cannot be patched. Input is not mutated.
 * Retains the server's live pace context, so manual drafts use the same clock
 * and reference curve as the saved report; changed goals scale expectations.
 */
export function reassembleLedger(
  data: LedgerData,
  patches: Record<string, LedgerDayPatch> = {},
  goals: WeeklyGoal[] = ledgerWeeklyGoals(data),
  hoursPaceContext: HoursPaceContext | undefined = data.hoursPaceContext,
): LedgerData {
  const entries = new Map<string, LedgerEntry>();
  const hoursByDay = new Map<string, number>();
  for (const day of data.days) {
    if (!day.inRange) {
      continue;
    }
    entries.set(day.day, { ...ledgerEntryFromDay(day), ...patches[day.day] });
    hoursByDay.set(day.day, day.hours);
  }
  const rangeStart = data.days.find((day) => day.inRange)?.day ?? data.today;
  return assembleLedger(
    data.days.map((day) => day.day),
    entries,
    hoursByDay,
    data.today,
    rangeStart,
    goals,
    hoursPaceContext,
    ledgerArrivals(data.days),
    ledgerDues(data.days),
  );
}
