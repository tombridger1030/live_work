import { expect, test } from "bun:test";
import {
  assembleLedger,
  dayRange,
  newOutreachSends,
  weeklyProgress,
} from "@/lib/ledger";
import type { ManualCounts } from "@/lib/ledger-fields";
import { applyLedgerOverrides } from "@/lib/ledger-overrides";
import { sendLines } from "@/lib/ledger-ui";
import type { LedgerEntry } from "@/lib/types";
import { connectionRequestGoal } from "@/lib/weekly-goal";

// The owner's targets from Mon Nov 16, 2026: 300 cold emails a day, 250
// LinkedIn requests a week (50 a weekday), a follow-up to every accept within
// a day, and 25 warm reach-outs a day.
const TARGETS = {
  kind: "targets",
  emails: 2100,
  connectionRequests: 250,
  warmReachouts: 175,
} as const;

function ledger(
  logged: Record<string, Partial<ManualCounts>>,
  today: string,
  from = "2026-11-16",
) {
  const entries = new Map<string, LedgerEntry>(
    Object.entries(logged).map(([day, counts]) => [
      day,
      { day, featureDone: false, commits: 0, merges: 0, ...counts },
    ]),
  );
  return assembleLedger(
    dayRange(from, "2026-11-22"),
    entries,
    new Map(),
    today,
    from,
    // A saved goal the targets replace without re-saving.
    [connectionRequestGoal("2026-10-12", 100, 55)],
  );
}

test("from Nov 16 every week asks for the owner's targets, whatever goal was saved", () => {
  const data = ledger({ "2026-11-16": { emailsSent: 1 } }, "2026-11-16");
  expect(data.weeks[0].goal).toEqual({ outreach: TARGETS, hours: 70 });
  expect(data.days[0].targets?.outreach).toEqual({
    kind: "targets",
    emails: 300,
    connectionRequests: 50,
    warmReachouts: 25,
  });
});

test("each target is a quarter of the outreach points; extra emails never cover a missed one", () => {
  const data = ledger(
    { "2026-11-16": { emailsSent: 400, connectionRequests: 25 } },
    "2026-11-16",
  );
  const monday = data.days[0];
  expect(monday.sends).toEqual({
    emails: { required: 300, done: 300 },
    connectionRequests: { required: 50, done: 25 },
    acceptFollowUps: { required: 0, done: 0 },
    warmReachouts: { required: 25, done: 0 },
  });
  // (1 + 0.5 + 1 + 0) / 4 of 50 outreach points.
  expect(monday.scoreParts).toEqual({ goals: 31, code: 0, hours: 0 });
  // Emails count toward the day, so they are no longer a weekly bonus.
  expect(data.weeks[0].emailBonus).toBe(0);
});

test("every accept is owed a follow-up by the next day", () => {
  const data = ledger(
    {
      "2026-11-16": { connections: 6, linkedinMessages: 2 },
      "2026-11-17": { connections: 3, linkedinMessages: 3 },
    },
    "2026-11-17",
  );
  const [monday, tuesday] = data.days;
  if (!monday.sends || "outreach" in monday.sends) throw new Error("expected target sends");
  if (!tuesday.sends || "outreach" in tuesday.sends) throw new Error("expected target sends");
  // Monday's own accepts get the rest of Monday; two were followed up the same day.
  expect(monday.sends.acceptFollowUps).toEqual({ required: 0, done: 0 });
  // Tuesday owes the other four; Tuesday's own three accepts are not due yet.
  expect(tuesday.sends.acceptFollowUps).toEqual({ required: 4, done: 3 });
});

test("requests catch up over the week; emails and warm reach-outs stay at their daily number", () => {
  const weekday = { connectionRequests: 40, emailsSent: 100 };
  const data = ledger(
    {
      "2026-11-16": weekday,
      "2026-11-17": weekday,
      "2026-11-18": weekday,
      "2026-11-19": weekday,
      "2026-11-20": weekday,
    },
    "2026-11-21",
  );
  expect(data.days[1].targets?.outreach).toEqual({
    kind: "targets",
    emails: 300,
    connectionRequests: 50, // 210 left over 4 weekdays: the planned 50
    warmReachouts: 25,
  });
  expect(data.days[5].targets?.outreach).toEqual({
    kind: "targets",
    emails: 300,
    connectionRequests: 34, // 50 left, Saturday's share of Sat + half a Sunday
    warmReachouts: 25,
  });
});

test("days before Nov 16 keep the goals and scores they had", () => {
  const logged = {
    "2026-11-12": { connectionRequests: 50, emailsSent: 40, connections: 5 },
    "2026-11-13": { connectionRequests: 30, linkedinMessages: 5 },
  };
  const before = ledger(logged, "2026-11-15", "2026-11-09");
  const after = ledger(
    { ...logged, "2026-11-16": { emailsSent: 300, warmReachouts: 25 } },
    "2026-11-17",
    "2026-11-09",
  );
  const lastWeek = (data: typeof before) => data.days.slice(0, 7);
  expect(lastWeek(after).map((day) => [day.dailyValue, day.sends])).toEqual(
    lastWeek(before).map((day) => [day.dailyValue, day.sends]),
  );
  expect(after.weeks[0].weeklyValue).toBe(before.weeks[0].weeklyValue);
  expect(after.weeks[0].goal.outreach.kind).toBe("channels");
});

test("the week scores each target on its own", () => {
  const progress = weeklyProgress(
    { touches: 2225, emails: 2100, connectionRequests: 125, warmReachouts: 0 },
    0,
    { outreach: TARGETS, hours: 70 },
  );
  expect(progress.outreachPct).toBeCloseTo((1 + 0.5 + 0) / 3, 10);
  expect(progress.emailBonus).toBe(0);
});

test("the Telegram pace ladder and the day header read the four targets", () => {
  const monday = ledger(
    { "2026-11-16": { emailsSent: 400, connectionRequests: 25 } },
    "2026-11-16",
  ).days[0];
  if (!monday.sends || !monday.targets) throw new Error("expected a scored day");
  // New prospects only: emails, requests, and warm reach-outs, each capped.
  expect(newOutreachSends(monday.sends)).toEqual({ required: 375, done: 325 });
  expect(
    sendLines(monday.sends, monday.targets.outreach).map(
      ({ label, progress }) => `${label} ${progress.done}/${progress.required}`,
    ),
  ).toEqual([
    "Cold emails 300/300",
    "LinkedIn requests 25/50",
    "LinkedIn follow-ups 0/0",
    "Warm reach-outs 0/25",
  ]);
});

test("warm reach-outs saved on the deployed overlay score like any other count", () => {
  const published = ledger({ "2026-11-16": { emailsSent: 300 } }, "2026-11-16");
  const saved = applyLedgerOverrides(published, {
    days: { "2026-11-16": { warmReachouts: 25, followUpsSent: 2 } },
    weeks: {},
  });
  const monday = saved.days[0];
  expect(monday.warmReachouts).toBe(25);
  expect(monday.followUpsSent).toBe(2);
  if (!monday.sends || "outreach" in monday.sends) throw new Error("expected target sends");
  expect(monday.sends.warmReachouts).toEqual({ required: 25, done: 25 });
  // 300 emails, requests 0 of 50, nothing owed, 25 warm: (1 + 0 + 1 + 1) / 4.
  expect(monday.scoreParts?.goals).toBe(38);
});
