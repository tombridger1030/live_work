import { describe, expect, test } from "bun:test";
import { assembleLedger, dayRange, resolveWeeklyGoal } from "@/lib/ledger";
import { MANUAL_COUNT_FIELDS } from "@/lib/ledger-fields";
import type { LedgerEntry } from "@/lib/types";

test("a week sums every manual count over its elapsed days only", () => {
  // 2026-06-22 is a Monday; today is Wednesday, so Thursday's entry is not yet real.
  const days = dayRange("2026-06-22", "2026-06-28");
  const entries = new Map<string, LedgerEntry>([
    [
      days[0],
      {
        day: days[0],
        featureDone: false,
        commits: 0,
        merges: 0,
        reachouts: 40,
        emailsSent: 10,
        linkedinReplies: 2,
      },
    ],
    [
      days[2],
      {
        day: days[2],
        featureDone: false,
        commits: 0,
        merges: 0,
        reachouts: 60,
        connectionRequests: 5,
        replies: 3,
      },
    ],
    [
      days[3],
      {
        day: days[3],
        featureDone: false,
        commits: 0,
        merges: 0,
        reachouts: 999,
      },
    ],
  ]);
  const week = assembleLedger(days, entries, new Map(), days[2], days[0])
    .weeks[0];

  expect(week.counts.reachouts).toBe(100);
  expect(week.counts.emailsSent).toBe(10);
  expect(week.counts.connectionRequests).toBe(5);
  expect(week.counts.replies).toBe(3);
  expect(week.counts.linkedinReplies).toBe(2);
  expect(Object.keys(week.counts).sort()).toEqual(
    [...MANUAL_COUNT_FIELDS].sort(),
  );
  // New-prospect touches: unsplit touches + emails + requests. Replies never count.
  expect(week.touches).toBe(115);
});

test("a stored row missing newer counts reads them as zero", () => {
  const days = dayRange("2026-06-22", "2026-06-28");
  const legacyRow = {
    day: days[0],
    featureDone: false,
    commits: 0,
    merges: 0,
    reachouts: 12,
    replies: 1,
    meetings: 0,
  };
  const data = assembleLedger(
    days,
    new Map([[days[0], legacyRow]]),
    new Map(),
    days[0],
    days[0],
  );
  expect(data.days[0].emailsSent).toBe(0);
  expect(data.days[0].linkedinMessages).toBe(0);
  expect(data.days[0].reachouts).toBe(12);
  expect(Number.isNaN(data.days[0].dailyValue)).toBe(false);
});

describe("the decided 70 hour goal", () => {
  const saved = [{ weekStart: "2026-10-26", reachouts: 200, hours: 60, emails: 0, connectionRequests: 200 }] as unknown as Parameters<typeof resolveWeeklyGoal>[1];

  test("applies from Nov 2 with no re-saving, whatever an older goal says", () => {
    expect(resolveWeeklyGoal("2026-11-02", saved).hours).toBe(70);
    expect(resolveWeeklyGoal("2026-12-28", saved).hours).toBe(70);
  });

  test("never rewrites a week before the decision", () => {
    expect(resolveWeeklyGoal("2026-10-26", saved).hours).toBe(60);
  });
});

describe("the 50/20/30 split and the daily hours bar", () => {
  const entry = (day: string, merges: number, connectionRequests = 0) =>
    [day, { day, merges, commits: merges, connectionRequests }] as [string, LedgerEntry];
  const build = (today: string, entries: [string, LedgerEntry][], hours: [string, number][]) =>
    assembleLedger(dayRange("2026-10-26", "2026-11-15"), new Map(entries), new Map(hours), today, "2026-10-26");
  const dayOf = (data: ReturnType<typeof build>, day: string) => data.days.find((candidate) => candidate.day === day)!;

  test("any merged PR earns all 20 code points, however many", () => {
    const data = build("2026-11-05", [entry("2026-11-03", 2), entry("2026-11-04", 67), entry("2026-11-05", 0)], []);
    expect(dayOf(data, "2026-11-03").scoreParts?.code).toBe(20);
    expect(dayOf(data, "2026-11-04").scoreParts?.code).toBe(20);
    expect(dayOf(data, "2026-11-05").scoreParts?.code).toBe(0);
  });

  test("the parts always add up to the day's score", () => {
    const data = build("2026-11-05", [entry("2026-11-04", 1, 5)], [["2026-11-04", 6]]);
    const day = dayOf(data, "2026-11-04");
    expect(day.dailyValue).toBe(day.scoreParts!.goals + day.scoreParts!.code! + day.scoreParts!.hours);
  });

  test("a perfect outreach day is worth 50, not 70, and hours stay worth 30", () => {
    const data = build("2026-11-05", [entry("2026-11-04", 0, 1000)], [["2026-11-04", 12]]);
    expect(dayOf(data, "2026-11-04").scoreParts).toEqual({ goals: 50, code: 0, hours: 30 });
  });

  test("days before the split keep the score they earned", () => {
    const data = build("2026-11-05", [entry("2026-10-30", 5, 1000)], [["2026-10-30", 12]]);
    const parts = dayOf(data, "2026-10-30").scoreParts!;
    expect(parts.goals).toBe(70);
    expect(parts.code).toBeUndefined();
  });

  test("missed hours don't roll forward: Friday's bar is the same after an empty week", () => {
    const empty = build("2026-11-06", [], [["2026-10-30", 9.9]]);
    const full = build("2026-11-06", [], [["2026-10-30", 9.9], ["2026-11-02", 9], ["2026-11-03", 9]]);
    expect(dayOf(empty, "2026-11-06").targets?.hours).toBe(10.9);
    expect(dayOf(full, "2026-11-06").targets?.hours).toBe(10.9);
  });

  test("the bar stays within an hour of the best day on record", () => {
    const data = build("2026-11-06", [], [["2026-10-30", 7]]);
    expect(dayOf(data, "2026-11-06").targets?.hours).toBe(8);
  });

  test("a week's code points follow its days with a merged PR, weekends included", () => {
    const data = build("2026-11-08", [entry("2026-11-02", 1), entry("2026-11-03", 1), entry("2026-11-07", 3)], []);
    const week = data.weeks.find((candidate) => candidate.weekStart === "2026-11-02")!;
    expect(week.scoreParts.code).toBe(9);
  });
});

describe("no days off, just short weekends", () => {
  const build = (today: string) =>
    assembleLedger(dayRange("2026-10-26", "2026-11-15"), new Map(), new Map([["2026-10-30", 20], ["2026-11-07", 3]]), today, "2026-10-26");
  const data = build("2026-11-08");
  const dayOf = (day: string) => data.days.find((candidate) => candidate.day === day)!;

  test("a weekend from Nov 2 has a score and half a weekday's hours", () => {
    expect(dayOf("2026-11-07").dailyValue).not.toBeNull();
    expect(dayOf("2026-11-07").targets?.hours).toBe(5.9);
    expect(dayOf("2026-11-08").targets?.hours).toBe(5.9);
    expect(dayOf("2026-11-06").targets?.hours).toBe(11.7);
  });

  test("a weekend before Nov 2 stays unscored", () => {
    expect(dayOf("2026-11-01").dailyValue).toBeNull();
    expect(dayOf("2026-11-01").targets).toBeNull();
  });
});
