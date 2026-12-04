import { captureIntervalMinutes } from "@/lib/time";
import { PLAN_DAY_END, PLAN_DAY_START, type PlanBlock } from "@/lib/plan";

export type PresenceFrame = { minute: number; present: boolean };

/** A missed capture between two present frames is still the same sitting. */
const SAME_SITTING_GAP_MINUTES = 2 * captureIntervalMinutes;
/** Week view shows sittings, not every short step away. */
const LOGGED_MERGE_GAP_MINUTES = 30;

/** For each minute of the day, whether the camera saw the owner, filling the gap between captures. */
export function presentMinutes(frames: readonly PresenceFrame[]): boolean[] {
  const present = new Array<boolean>(24 * 60).fill(false);
  const sorted = [...frames].sort((left, right) => left.minute - right.minute);
  sorted.forEach((frame, index) => {
    if (!frame.present) return;
    const next = sorted[index + 1];
    const end = next?.present && next.minute - frame.minute <= SAME_SITTING_GAP_MINUTES
      ? next.minute
      : frame.minute + captureIntervalMinutes;
    for (let minute = frame.minute; minute < Math.min(end, present.length); minute++) present[minute] = true;
  });
  return present;
}

/**
 * Works out what happened on one day from the camera and the plan.
 *
 * Present time takes the title of the work block it falls in, otherwise
 * "Unplanned". Away time inside a planned away block takes that block's title.
 * Away time with nothing scheduled is drift, but only between the first time
 * the owner sat down and the day's end of evidence: `nowMinutes` today, the last
 * present frame on a finished day. Before sitting down isn't drift, it's a late
 * start the plan column already shows.
 *
 * Preconditions: frame minutes are local to `day`. Pass `nowMinutes` only for
 * today; null marks a finished day. Postconditions: blocks are ascending, don't
 * overlap, sit inside the visible day, and have deterministic ids, so repeated
 * reads return the same result. Future time is never reported.
 */
export function assembleActuals(day: string, plan: readonly PlanBlock[], frames: readonly PresenceFrame[], nowMinutes: number | null): PlanBlock[] {
  const present = presentMinutes(frames);
  const first = present.indexOf(true);
  const last = present.lastIndexOf(true);
  const evidenceEnd = nowMinutes ?? (last === -1 ? PLAN_DAY_END : last + 1);
  const dayPlan = plan.filter((block) => block.day === day);

  const describe = (minute: number): Pick<PlanBlock, "title" | "kind"> | null => {
    const covering = dayPlan.filter((block) => block.start <= minute && minute < block.end);
    if (present[minute]) {
      const work = covering.find((block) => block.kind === "work");
      return { title: work?.title || "Unplanned", kind: "work" };
    }
    const away = covering.find((block) => block.kind === "away");
    if (away) return { title: away.title, kind: "away" };
    return first !== -1 && minute > first && minute <= last ? { title: "Drift", kind: "drift" } : null;
  };

  const blocks: PlanBlock[] = [];
  for (let minute = PLAN_DAY_START; minute < Math.min(PLAN_DAY_END, evidenceEnd); minute++) {
    const described = describe(minute);
    if (!described) continue;
    const previous = blocks.at(-1);
    if (previous && previous.end === minute && previous.title === described.title && previous.kind === described.kind) {
      previous.end = minute + 1;
    } else {
      blocks.push({ id: `actual-${day}-${minute}`, day, start: minute, end: minute + 1, timer: false, ...described });
    }
  }
  return blocks;
}

/** The sittings to show on the week view, merged so a short step away doesn't split them. */
export function loggedSittings(frames: readonly PresenceFrame[]): { start: number; end: number }[] {
  const present = presentMinutes(frames);
  const sittings: { start: number; end: number }[] = [];
  for (let minute = PLAN_DAY_START; minute < PLAN_DAY_END; minute++) {
    if (!present[minute]) continue;
    const previous = sittings.at(-1);
    if (previous && minute - previous.end <= LOGGED_MERGE_GAP_MINUTES) previous.end = minute + 1;
    else sittings.push({ start: minute, end: minute + 1 });
  }
  return sittings;
}
