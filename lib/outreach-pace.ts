import { newTouches, type ManualCounts } from "@/lib/ledger-fields";
import { isValidDayKey } from "@/lib/time";

// Outreach pace: the single source of how a weekly goal becomes one day's
// bar. Goals are planned Monday to Friday; Saturday and Sunday catch up on
// whatever the weekdays left undone, so being behind spreads over the rest of
// the week instead of piling onto Friday.

/**
 * A week's outreach goal, or one day's share of it. Weeks saved before the
 * channel split carry one combined touches number; later weeks carry one
 * number per channel. From Nov 16, 2026 every week carries the owner's fixed
 * `targets` (cold emails, connection requests, warm reach-outs), each scored
 * on its own.
 */
export type OutreachGoal =
  | { kind: "touches"; touches: number }
  | { kind: "channels"; emails: number; connectionRequests: number }
  | {
      kind: "targets";
      emails: number;
      connectionRequests: number;
      warmReachouts: number;
    };

/** What has been sent, in every unit an outreach goal can be measured in. */
export type OutreachTally = {
  touches: number;
  emails: number;
  connectionRequests: number;
  warmReachouts: number;
};

export function outreachTally(
  counts: Pick<
    ManualCounts,
    "reachouts" | "emailsSent" | "connectionRequests" | "warmReachouts"
  >,
): OutreachTally {
  return {
    touches: newTouches(counts),
    emails: counts.emailsSent,
    connectionRequests: counts.connectionRequests,
    warmReachouts: counts.warmReachouts,
  };
}

// Monday-first weekday index: 0 = Mon ... 6 = Sun.
function mondayIndex(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

// How much work each day of a Monday-first week holds. Owner, 2026-10-23:
// "sunday will always be a half day. but saturdays i spend all day working."
const DAY_WEIGHTS = [1, 1, 1, 1, 1, 1, 0.5] as const;
const HOURS_ABOVE_BEST_DAY = 1;
/** No days off, just short weekends (owner, 2026-11-05): each is half a weekday. */
const HOURS_DAY_WEIGHTS = [1, 1, 1, 1, 1, 0.5, 0.5] as const;
const WEEKDAYS = 5;
const DAYS_PER_WEEK = 7;

// Weight of `day` and every later day through Sunday.
function weightLeft(day: string): number {
  return DAY_WEIGHTS.slice(mondayIndex(day)).reduce((sum, w) => sum + w, 0);
}

/** True Monday to Friday: the days goals are planned on and scored. */
export function isWeekday(day: string): boolean {
  return mondayIndex(day) < WEEKDAYS;
}

/** Weekdays from `day` through Friday, counting `day` itself; 0 on a weekend. */
export function weekdaysLeft(day: string): number {
  return isWeekday(day) ? WEEKDAYS - mondayIndex(day) : 0;
}

/**
 * Which days a weekly goal is planned on. "weekdays" (outreach, the default):
 * Monday to Friday carry the plan and the weekend only catches up. "week"
 * (hours, decision 2026-10-09): the goal includes the weekend, so every day
 * carries its weighted share.
 */
export type PaceOptions = {
  decimals?: number;
  plan?: "weekdays" | "week";
};

/**
 * One day's catch-up bar for one weekly number.
 *
 * With R = max(0, weeklyGoal - loggedEarlier), each day weighted by
 * DAY_WEIGHTS (Mon-Sat 1, Sun 0.5), and the even share
 * R x weight(day) / weight of the days left through Sunday:
 * - plan "weekdays", Monday to Friday: max(min(weeklyGoal / 5, R / weekdays
 *   left), even share). On pace that is today's weekday split; behind, today
 *   asks the planned pace and the weekend takes the rest, until the even share
 *   is larger. 200 a week with 146 left on Friday: 59, then 58 Saturday, 29
 *   Sunday.
 * - plan "week", or a weekend under either plan: the even share. Sunday asks
 *   everything left; there is no cap here (the ledger caps weekend hours at
 *   what one day can count).
 *
 * @param weeklyGoal the week's goal, a finite number >= 0
 * @param loggedEarlier logged on earlier days of the same Monday-start week
 *   (not counting `day`), finite and >= 0. Excluding `day` is what keeps the
 *   bar still while the day itself is logged.
 * @param day a real YYYY-MM-DD day key
 * @param options.decimals precision the bar is rounded up to: 0 for counts
 *   (whole messages, the default), 1 for hours (tenths). An integer 0 to 3.
 * @param options.plan "weekdays" (default) or "week"; see PaceOptions.
 * @returns a bar >= 0, rounded up at `decimals` so doing the shown amount
 *   always clears it, and never above R rounded up. 0 means ahead of pace.
 *   Logging exactly every bar lands the week on its goal (to `decimals`), and
 *   more left never lowers a bar.
 * @throws on a negative or non-finite count, an invalid day key, or invalid
 *   `decimals`.
 */
/**
 * A day's hours bar under the owner's rule (2026-11-04): its plain share of the
 * week's goal, weekends at half, and never more than about an hour above the best day
 * on record. Missed hours don't roll forward, so a bad Monday can't make Friday ask
 * for 17 hours; the week simply lands short.
 *
 * @param weeklyGoal hours, finite and >= 0
 * @param bestEarlier most hours on any earlier day; 0 with no history, which means
 *   no cap yet, since there's nothing to measure against
 */
export function dailyHoursBar(weeklyGoal: number, day: string, bestEarlier: number): number {
  const totalWeight = HOURS_DAY_WEIGHTS.reduce((sum, weight) => sum + weight, 0);
  const share = (weeklyGoal * HOURS_DAY_WEIGHTS[mondayIndex(day)]) / totalWeight;
  const capped = bestEarlier > 0 ? Math.min(share, bestEarlier + HOURS_ABOVE_BEST_DAY) : share;
  return Math.ceil(capped * 10 - 1e-9) / 10;
}

export function catchUpBar(
  weeklyGoal: number,
  loggedEarlier: number,
  day: string,
  { decimals = 0, plan = "weekdays" }: PaceOptions = {},
): number {
  if (
    !Number.isFinite(weeklyGoal) ||
    weeklyGoal < 0 ||
    !Number.isFinite(loggedEarlier) ||
    loggedEarlier < 0
  ) {
    throw new Error(
      `catchUpBar needs finite counts >= 0, got goal ${weeklyGoal}, logged ${loggedEarlier}`,
    );
  }
  if (!isValidDayKey(day)) {
    throw new Error(`catchUpBar needs a YYYY-MM-DD day, got ${day}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) {
    throw new Error(`catchUpBar needs 0 to 3 decimals, got ${decimals}`);
  }
  const left = Math.max(0, weeklyGoal - loggedEarlier);
  const evenShare = (left * DAY_WEIGHTS[mondayIndex(day)]) / weightLeft(day);
  const share =
    plan === "weekdays" && isWeekday(day)
      ? Math.max(
          Math.min(weeklyGoal / WEEKDAYS, left / weekdaysLeft(day)),
          evenShare,
        )
      : evenShare;
  const factor = 10 ** decimals;
  // The epsilon keeps float noise (11.000000001) from rounding up a whole step.
  return Math.max(0, Math.ceil(share * factor - 1e-9) / factor);
}

/**
 * One day's outreach bar in the same shape as the week's goal: one catch-up
 * bar per number in it. Weekends get a bar too; it is what is left to catch
 * up. Under the owner's `targets`, cold emails and warm reach-outs are the same
 * share every day and a short day never rolls forward; only connection
 * requests catch up.
 */
export function dailyOutreachBar(
  goal: OutreachGoal,
  loggedEarlier: OutreachTally,
  day: string,
): OutreachGoal {
  if (goal.kind === "touches") {
    return {
      kind: "touches",
      touches: catchUpBar(goal.touches, loggedEarlier.touches, day),
    };
  }
  if (goal.kind === "targets") {
    return {
      kind: "targets",
      emails: Math.ceil(goal.emails / DAYS_PER_WEEK),
      connectionRequests: catchUpBar(
        goal.connectionRequests,
        loggedEarlier.connectionRequests,
        day,
      ),
      warmReachouts: Math.ceil(goal.warmReachouts / DAYS_PER_WEEK),
    };
  }
  return {
    kind: "channels",
    emails: catchUpBar(goal.emails, loggedEarlier.emails, day),
    connectionRequests: catchUpBar(
      goal.connectionRequests,
      loggedEarlier.connectionRequests,
      day,
    ),
  };
}

/**
 * How many new-prospect sends a bar requires, and how many of them are done.
 * Each channel is capped at its own bar before they are combined, so extra
 * emails never cover skipped requests.
 */
export function outreachRequirement(
  tally: OutreachTally,
  bar: OutreachGoal,
): { required: number; done: number } {
  if (bar.kind === "touches") {
    const required = Math.max(0, bar.touches);
    return { required, done: Math.min(tally.touches, required) };
  }
  const emails = Math.max(0, bar.emails);
  const requests = Math.max(0, bar.connectionRequests);
  const warm = bar.kind === "targets" ? Math.max(0, bar.warmReachouts) : 0;
  return {
    required: emails + requests + warm,
    done:
      Math.min(tally.emails, emails) +
      Math.min(tally.connectionRequests, requests) +
      Math.min(tally.warmReachouts, warm),
  };
}

/**
 * Share of an outreach bar cleared, 0 to 1. A bar of zero counts as met. The
 * owner's `targets` count equally, each capped at its own number, so 300 emails
 * never outweigh 50 requests; older goals pool every send.
 */
export function outreachProgress(
  tally: OutreachTally,
  bar: OutreachGoal,
): number {
  if (bar.kind === "targets") {
    const shares = [
      [tally.emails, bar.emails],
      [tally.connectionRequests, bar.connectionRequests],
      [tally.warmReachouts, bar.warmReachouts],
    ].map(([done, target]) => (target > 0 ? Math.min(1, done / target) : 1));
    return shares.reduce((sum, share) => sum + share, 0) / shares.length;
  }
  const { required, done } = outreachRequirement(tally, bar);
  return required > 0 ? done / required : 1;
}

/** The bar as one number: touches, or every channel's number added up. */
export function outreachBarTotal(bar: OutreachGoal): number {
  if (bar.kind === "touches") {
    return bar.touches;
  }
  return (
    bar.emails +
    bar.connectionRequests +
    (bar.kind === "targets" ? bar.warmReachouts : 0)
  );
}

/**
 * True when a week's goal counts emails: a legacy touches goal (emails were
 * touches), a channel goal with an email number, or the owner's targets. Weeks
 * from Oct 12 to Nov 15, 2026 ask for 0 emails (see `outreachGoalOf`), and
 * their emails are bonus instead (see `weeklyProgress`), so no email is ever
 * counted twice.
 */
export function countsEmails(goal: OutreachGoal): boolean {
  return goal.kind === "touches" || goal.emails > 0;
}

/** What a week's outreach goal counts, in the owner's words: "touches", "requests", "emails + requests", or "emails + requests + warm". */
export function outreachGoalUnit(goal: OutreachGoal): string {
  if (goal.kind === "touches") {
    return "touches";
  }
  if (goal.kind === "targets") {
    return "emails + requests + warm";
  }
  return countsEmails(goal) ? "emails + requests" : "requests";
}

/**
 * What counts toward a week's goal, as one uncapped number: every new touch
 * for a touches goal; requests, plus emails only when the goal counts them,
 * for a channel goal.
 */
export function outreachDone(tally: OutreachTally, goal: OutreachGoal): number {
  if (goal.kind === "touches") {
    return tally.touches;
  }
  return (
    (countsEmails(goal) ? tally.emails : 0) +
    tally.connectionRequests +
    (goal.kind === "targets" ? tally.warmReachouts : 0)
  );
}
