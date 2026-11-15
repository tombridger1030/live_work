import { expect, test } from "bun:test";
import {
  assembleLedger,
  dailyValue,
  weeklyProgress,
  hoursFromPresent,
  dayRange,
  activeDayStreak,
  dailyScore,
  reassembleLedger,
  resolveWeeklyGoal,
  WEEKLY_REACHOUT_TARGET,
  WEEKLY_HOURS_TARGET,
  type DailyTargets,
} from "@/lib/ledger";
import { readManualCounts } from "@/lib/ledger-fields";
import type { OutreachTally } from "@/lib/outreach-pace";
import type { LedgerEntry, WeeklyGoal } from "@/lib/types";

const touches = (count: number): OutreachTally => ({
  touches: count,
  emails: 0,
  connectionRequests: 0,
  warmReachouts: 0,
});

// A weekday bar of 50 touches and 10 hours.
const WEEKDAY: DailyTargets = {
  outreach: { kind: "touches", touches: 50 },
  hours: 10,
};

function entry(day: string, fields: Partial<LedgerEntry> = {}): LedgerEntry {
  return { day, featureDone: false, commits: 0, merges: 0, ...fields };
}

test("legacy feature flags survive without affecting activity, charts, or streaks", () => {
  const days = dayRange("2026-08-03", "2026-08-09");
  const build = (featureDone: boolean) =>
    assembleLedger(
      days,
      new Map(
        days.map((day) => [day, entry(day, { featureDone, reachouts: 0 })]),
      ),
      new Map(),
      days[6],
      days[0],
    );
  const legacy = build(true);
  const empty = build(false);
  expect(legacy.days.every((day) => day.featureDone)).toBe(true);
  expect(
    legacy.days.every((day) => (day.dailyValue ?? 0) === 0 && !day.active),
  ).toBe(true);
  expect(legacy.totals).toEqual(empty.totals);
  expect(legacy.totals.activeDayStreak).toBe(0);
  expect(legacy.dailyChart).toEqual(empty.dailyChart);
  expect(legacy.weeklyChart).toEqual(empty.weeklyChart);
});

test("a week splits 70 points for goals and 30 for hours, with independent caps", () => {
  expect(weeklyProgress(touches(250), 0).weeklyValue).toBe(70);
  expect(weeklyProgress(touches(0), 70).weeklyValue).toBe(30);
  expect(weeklyProgress(touches(125), 35).weeklyValue).toBe(50);
  expect(weeklyProgress(touches(250000), 0).weeklyValue).toBe(70);
  expect(weeklyProgress(touches(250), 70).weeklyValue).toBe(100);
  expect(
    weeklyProgress(touches(0), 0, {
      outreach: { kind: "touches", touches: 0 },
      hours: 0,
    }),
  ).toEqual({
    outreachPct: 1,
    hoursPct: 1,
    scoreParts: { goals: 70, hours: 30 },
    baseValue: 100,
    emailBonus: 0,
    weeklyValue: 100,
  });
});

test("dayRange returns inclusive consecutive days", () => {
  // 2026-06-22 is a Monday, 2026-06-28 the following Sunday.
  const days = dayRange("2026-06-22", "2026-06-28");
  expect(days.length).toBe(7);
  expect(days[0]).toBe("2026-06-22");
  expect(days[6]).toBe("2026-06-28");
  expect(new Date(`${days[0]}T12:00:00Z`).getUTCDay()).toBe(1); // Monday
  expect(new Date(`${days[6]}T12:00:00Z`).getUTCDay()).toBe(0); // Sunday
});

test("hoursFromPresent converts present snapshots to hours", () => {
  expect(hoursFromPresent(144)).toBe(12); // 144 snapshots * 5min = 720min = 12h
  expect(hoursFromPresent(0)).toBe(0);
  expect(hoursFromPresent(6)).toBe(0.5);
});

test("a weekday gives 70 points for finishing its goals and 30 for its hours", () => {
  const sent = (reachouts: number) => readManualCounts({ reachouts });
  expect(dailyValue(sent(0), 0, WEEKDAY, null)).toBe(0);
  expect(dailyValue(sent(50), 0, WEEKDAY, null)).toBe(70); // every send done, no hours
  expect(dailyValue(sent(0), 10, WEEKDAY, null)).toBe(30);
  expect(dailyValue(sent(50), 10, WEEKDAY, null)).toBe(100);
  expect(dailyValue(sent(50000), 0, WEEKDAY, null)).toBe(70);
  expect(dailyValue(sent(0), 10000, WEEKDAY, null)).toBe(30);
  expect(dailyValue(sent(25), 5, WEEKDAY, null)).toBe(50);
  expect(dailyScore(sent(25), 5, WEEKDAY, null)).toEqual({
    goals: 35,
    hours: 15,
  });
});

// Amended 2026-10-13 by the owner: first LinkedIn messages owed (1st touches
// since 2026-10-14) count toward the goals share; email follow-ups never do.
test("answering replies and 1st touches count toward the goals share; email follow-ups never do", () => {
  const due = {
    emailFollowUps: 12,
    linkedinMessages: 4,
    linkedinFollowUps: 0,
    emailRepliesAnswered: 6,
    linkedinRepliesAnswered: 4,
  };
  const everyOwedSend = {
    reachouts: 50,
    linkedinMessages: 4,
    emailRepliesAnswered: 6,
    linkedinRepliesAnswered: 4,
  };
  // 50 new touches + 4 first messages + 6 email + 4 LinkedIn answers owed = 64 required sends.
  expect(
    dailyScore(readManualCounts({ reachouts: 50 }), 10, WEEKDAY, due),
  ).toEqual({ goals: 55, hours: 30 }); // 50/64
  expect(dailyScore(readManualCounts(everyOwedSend), 10, WEEKDAY, due)).toEqual(
    { goals: 70, hours: 30 },
  );
  // Extra email answers cannot stand in for unanswered LinkedIn replies or messages.
  expect(
    dailyScore(
      readManualCounts({ reachouts: 50, emailRepliesAnswered: 20 }),
      0,
      WEEKDAY,
      due,
    ).goals,
  ).toBe(61); // 56/64
  // Email follow-ups due are a to-do: skipping them costs nothing, sending them adds nothing.
  expect(dailyScore(readManualCounts(everyOwedSend), 10, WEEKDAY, due)).toEqual(
    dailyScore(
      readManualCounts({ ...everyOwedSend, emailFollowUps: 12 }),
      10,
      WEEKDAY,
      due,
    ),
  );
});

test("a weekend has no targets and no score, and its work still counts toward the week", () => {
  const days = dayRange("2026-10-05", "2026-10-11");
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-10-05", reachouts: 150, hours: 55 },
  ];
  const hoursByDay = new Map([
    ["2026-10-10", 3],
    ["2026-10-11", 0],
  ]);
  const entries = new Map<string, LedgerEntry>([
    ["2026-10-10", entry("2026-10-10", { emailFollowUps: 6 })],
  ]);
  const data = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-10-11",
    "2026-10-05",
    goals,
  );
  const [saturday, sunday] = data.days.slice(5);
  expect([
    saturday.targets,
    saturday.dailyValue,
    sunday.targets,
    sunday.dailyValue,
  ]).toEqual([null, null, null, null]);
  expect(saturday.active).toBe(true); // worked: follow-ups and hours
  expect(data.weeks[0].creditedHours).toBe(3);
  expect(data.weeks[0].counts.emailFollowUps).toBe(6);
  expect(data.dailyChart.map((point) => point.day)).toEqual(days.slice(0, 5));
});

test("hours catch up over every day left through Sunday, Sunday counting half", () => {
  const days = dayRange("2026-10-05", "2026-10-11");
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-10-05", reachouts: 150, hours: 55 },
  ];
  const data = assembleLedger(
    days,
    new Map(),
    new Map([["2026-10-05", 9.5]]),
    "2026-10-07",
    "2026-10-05",
    goals,
  );
  expect(data.days.slice(0, 3).map((day) => day.targets?.hours)).toEqual([
    8.5, 8.3, 10.2,
  ]); // 55/6.5, 45.5/5.5, 45.5/4.5
});

test("an idle weekend never breaks the active-day streak", () => {
  const days = dayRange("2026-10-08", "2026-10-12"); // Thu .. Mon
  const entries = new Map<string, LedgerEntry>(
    ["2026-10-08", "2026-10-09", "2026-10-12"].map((day) => [
      day,
      entry(day, { reachouts: 5 }),
    ]),
  );
  const data = assembleLedger(
    days,
    entries,
    new Map(),
    "2026-10-12",
    "2026-10-08",
  );
  expect(data.totals.activeDayStreak).toBe(3);
});

test("the Oct 8 week: 150 goal, 42 sent Mon-Wed, the weekend shares the shortfall", () => {
  const days = dayRange("2026-10-05", "2026-10-11");
  const entries = new Map<string, LedgerEntry>([
    ["2026-10-05", entry("2026-10-05", { reachouts: 22 })],
    ["2026-10-06", entry("2026-10-06", { reachouts: 20 })],
    ["2026-10-08", entry("2026-10-08", { reachouts: 12 })],
  ]);
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-10-05", reachouts: 150, hours: 55 },
  ];
  // Seen on Sunday, so the whole week is real: nothing was logged Fri-Sun.
  const data = assembleLedger(
    days,
    entries,
    new Map(),
    "2026-10-11",
    "2026-10-05",
    goals,
  );
  const bars = data.days.map((day) => day.targets?.outreach ?? null);
  expect(bars).toEqual([
    { kind: "touches", touches: 30 }, // Monday: 150 / 5
    { kind: "touches", touches: 30 }, // 128 left: plan 30 beats 128 / 5.5
    { kind: "touches", touches: 30 }, // 108 left: plan 30 beats 108 / 4.5
    { kind: "touches", touches: 31 }, // 108 left / 3.5 (was 54 before weekends caught up)
    { kind: "touches", touches: 39 }, // 96 left / 2.5 (was 96)
    null,
    null,
  ]);
  // Weekends are never scored; they show what is left to catch up.
  expect(data.days.map((day) => day.catchUp?.outreach ?? null)).toEqual([
    null,
    null,
    null,
    null,
    null,
    { kind: "touches", touches: 64 }, // 96 left / 1.5
    { kind: "touches", touches: 96 }, // Sunday: everything left
  ]);
  expect(data.days.map((day) => day.dailyValue === null)).toEqual([
    false,
    false,
    false,
    false,
    false,
    true,
    true,
  ]);
  expect(data.weeks[0].touches).toBe(54);
  // Seen on Friday, the weekend has not happened: no catch-up on future days.
  const onFriday = assembleLedger(
    days,
    entries,
    new Map(),
    "2026-10-09",
    "2026-10-05",
    goals,
  );
  expect(onFriday.days.slice(5).map((day) => day.catchUp)).toEqual([
    null,
    null,
  ]);
});

test("a channel week paces emails and requests separately; unsplit touches do not count toward them", () => {
  const days = dayRange("2026-10-05", "2026-10-11");
  const entries = new Map<string, LedgerEntry>([
    [
      "2026-10-05",
      entry("2026-10-05", {
        emailsSent: 20,
        connectionRequests: 4,
        reachouts: 30,
      }),
    ],
  ]);
  const goals: WeeklyGoal[] = [
    {
      weekStart: "2026-10-05",
      reachouts: 150,
      hours: 55,
      emails: 100,
      connectionRequests: 50,
    },
  ];
  const data = assembleLedger(
    days,
    entries,
    new Map([["2026-10-05", 11]]), // clears Monday's 8.5-hour bar (55 / 6.5)
    "2026-10-06",
    "2026-10-05",
    goals,
  );
  const [monday, tuesday] = data.days;
  expect(monday.targets?.outreach).toEqual({
    kind: "channels",
    emails: 20,
    connectionRequests: 10,
  });
  expect(tuesday.targets?.outreach).toEqual({
    kind: "channels",
    emails: 20,
    connectionRequests: 10, // 46 left: plan 10 beats 46 / 5.5; the weekend takes the rest
  });
  // Emails met (20/20), requests 4/10: 24 of 30 required sends, full hours.
  expect(monday.scoreParts).toEqual({
    goals: Math.round(70 * (24 / 30)),
    hours: 30,
  });
  expect(data.weeks[0].goal.outreach).toEqual({
    kind: "channels",
    emails: 100,
    connectionRequests: 50,
  });
});

test("assembleLedger aggregates Monday-through-Sunday weekly goals", () => {
  const days = dayRange("2026-06-22", "2026-06-28");
  const entries = new Map<string, LedgerEntry>();
  [35, 35, 36, 36, 36, 36, 36].forEach((reachouts, index) =>
    entries.set(
      days[index],
      entry(days[index], { reachouts, featureDone: true }),
    ),
  );
  const hoursByDay = new Map(days.map((day) => [day, 10]));
  const data = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-07-10",
    "2026-06-22",
  );
  expect(data.weeks.length).toBe(1);
  const week = data.weeks[0];
  expect(week.touches).toBe(WEEKLY_REACHOUT_TARGET);
  expect(week.creditedHours).toBe(WEEKLY_HOURS_TARGET);
  expect(week.outreachPct).toBe(1);
  expect(week.hoursPct).toBe(1);
  expect(week.weeklyValue).toBe(100);
});

test("weekly targets stay historical while unsaved gaps inherit the latest earlier goal", () => {
  const days = dayRange("2026-06-22", "2026-07-12");
  const entries = new Map<string, LedgerEntry>(
    days.map((day) => [day, entry(day, { reachouts: 0 })]),
  );
  const hoursByDay = new Map<string, number>();
  const weekly: [string, string, number, number][] = [
    ["2026-06-22", "2026-06-24", 100, 40],
    ["2026-06-29", "2026-07-01", 125, 50],
    ["2026-07-06", "2026-07-08", 200, 80],
  ];
  for (const [weekStart, day, reachouts, hours] of weekly) {
    entries.set(day, entry(day, { reachouts }));
    for (const weekDay of days
      .filter((candidate) => candidate >= weekStart)
      .slice(0, 7)) {
      hoursByDay.set(weekDay, hours / 7);
    }
  }
  const goals: WeeklyGoal[] = weekly.map(([weekStart, , reachouts, hours]) => ({
    weekStart,
    reachouts,
    hours,
  }));
  const data = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-07-12",
    "2026-06-22",
    goals,
  );

  expect(
    data.weeks.map((week) => [week.goal, week.outreachPct, week.hoursPct]),
  ).toEqual([
    [{ outreach: { kind: "touches", touches: 100 }, hours: 40 }, 1, 1],
    [{ outreach: { kind: "touches", touches: 125 }, hours: 50 }, 1, 1],
    [{ outreach: { kind: "touches", touches: 200 }, hours: 80 }, 1, 1],
  ]);
  expect(resolveWeeklyGoal("2026-07-13", [goals[2], goals[0]])).toEqual({
    outreach: { kind: "touches", touches: 200 },
    hours: 80,
  });
  expect(resolveWeeklyGoal("2026-07-01", [goals[2], goals[0]])).toEqual({
    outreach: { kind: "touches", touches: 100 },
    hours: 40,
  });
});

test("assembleLedger keeps raw goals visible while using dailyValue for color/trends", () => {
  const days = ["2026-06-24"];
  const entries = new Map<string, LedgerEntry>([
    ["2026-06-24", entry("2026-06-24", { reachouts: 50, featureDone: true })],
  ]);
  const data = assembleLedger(
    days,
    entries,
    new Map([["2026-06-24", 10]]),
    "2026-06-24",
    "2026-06-24",
  );
  expect(data.days[0].reachouts).toBe(50);
  expect(data.days[0].hours).toBe(10);
  expect(data.days[0].featureDone).toBe(true);
  expect(data.days[0].dailyValue).toBeGreaterThan(0);
});

test("activeDayStreak skips an inactive today but breaks on inactive past days", () => {
  expect(
    activeDayStreak([
      { state: "past", active: true, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "today", active: false, restDay: false },
    ]),
  ).toBe(3);
  expect(
    activeDayStreak([
      { state: "past", active: true, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "today", active: false, restDay: false },
    ]),
  ).toBe(2);
  expect(
    activeDayStreak([
      { state: "past", active: true, restDay: false },
      { state: "past", active: false, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "today", active: true, restDay: false },
    ]),
  ).toBe(2);
  expect(
    activeDayStreak([
      { state: "past", active: true, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "past", active: true, restDay: false },
      { state: "future", active: false, restDay: false },
    ]),
  ).toBe(3);
  expect(
    activeDayStreak([
      { state: "past", active: false, restDay: false },
      { state: "today", active: false, restDay: false },
    ]),
  ).toBe(0);
  // An idle rest day is skipped; a worked one counts.
  expect(
    activeDayStreak([
      { state: "past", active: true, restDay: false },
      { state: "past", active: false, restDay: true },
      { state: "past", active: true, restDay: true },
      { state: "today", active: true, restDay: false },
    ]),
  ).toBe(3);
});

test("a day is scored against its own week's goal, not a built-in default", () => {
  // With a 100-touch / 50-hour week saved, Monday asks for 100 / 5 = 20 touches
  // and 50 / 6.5 = 7.7 hours, never the 250-touch / 70-hour default's 50 and 10.8.
  const days = dayRange("2026-08-03", "2026-08-09");
  const entries = new Map<string, LedgerEntry>([
    ["2026-08-03", entry("2026-08-03", { reachouts: 20 })],
  ]);
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-08-03", reachouts: 100, hours: 50 },
  ];
  const data = assembleLedger(
    days,
    entries,
    new Map([["2026-08-03", 10]]),
    "2026-08-03",
    "2026-08-03",
    goals,
  );
  const monday = data.days[0];
  expect(monday.targets?.outreach).toEqual({ kind: "touches", touches: 20 });
  expect(monday.targets?.hours).toBe(7.7);
  expect(monday.dailyValue).toBe(100);
});

test("hitting every weekday bar and the hours bar scores every day 100", () => {
  const days = dayRange("2026-07-27", "2026-08-02");
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-07-27", reachouts: 70, hours: 35 },
  ];
  // Weekdays carry the whole week: 14 touches and 7 hours each. The weekend is
  // idle and unscored.
  const hoursByDay = new Map(days.slice(0, 5).map((day) => [day, 7]));
  const entries = new Map<string, LedgerEntry>(
    days.slice(0, 5).map((day) => [day, entry(day, { reachouts: 14 })]),
  );
  const data = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-08-02",
    "2026-07-27",
    goals,
  );
  expect(
    data.days.map((day) =>
      day.targets?.outreach?.kind === "touches"
        ? day.targets?.outreach.touches
        : null,
    ),
  ).toEqual([14, 14, 14, 14, 14, null, null]);
  expect(data.days.map((day) => day.dailyValue)).toEqual([
    100,
    100,
    100,
    100,
    100,
    null,
    null,
  ]);
});

test("a later week's goal cannot move an earlier week's day or week scores", () => {
  const days = dayRange("2026-07-27", "2026-08-09");
  const entries = new Map<string, LedgerEntry>();
  const hoursByDay = new Map<string, number>();
  for (const day of days) {
    entries.set(day, entry(day, { reachouts: 10 }));
    hoursByDay.set(day, 5);
  }
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-07-27", reachouts: 70, hours: 35 },
    { weekStart: "2026-08-03", reachouts: 140, hours: 70 },
  ];
  const before = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-08-09",
    "2026-07-27",
    goals,
  );
  const after = assembleLedger(
    days,
    entries,
    hoursByDay,
    "2026-08-09",
    "2026-07-27",
    [...goals, { weekStart: "2026-08-10", reachouts: 1000, hours: 140 }],
  );
  expect(after.days.map((day) => [day.targets, day.dailyValue])).toEqual(
    before.days.map((day) => [day.targets, day.dailyValue]),
  );
  expect(after.weeks.map((week) => [week.goal, week.weeklyValue])).toEqual(
    before.weeks.map((week) => [week.goal, week.weeklyValue]),
  );
});

test("reassembling a ledger changes nothing, and a patch re-derives later bars in its week", () => {
  const days = dayRange("2026-10-05", "2026-10-11");
  const entries = new Map<string, LedgerEntry>([
    ["2026-10-05", entry("2026-10-05", { reachouts: 22, connections: 3 })],
  ]);
  const goals: WeeklyGoal[] = [
    { weekStart: "2026-10-05", reachouts: 150, hours: 55 },
  ];
  const data = assembleLedger(
    days,
    entries,
    new Map([["2026-10-05", 6]]),
    "2026-10-08",
    "2026-10-05",
    goals,
  );
  expect(reassembleLedger(data)).toEqual(data);

  const patched = reassembleLedger(data, { "2026-10-05": { reachouts: 60 } });
  expect(patched.days[0].reachouts).toBe(60);
  expect(patched.days[0].connections).toBe(3); // unpatched counts survive
  expect(patched.days[1].targets?.outreach).toEqual({
    kind: "touches",
    touches: 23,
  }); // (150 - 60) / 4, rounded up
  expect(patched.days[0].hours).toBe(6);
});

test("the reported Friday: 59 today, and the weekend plan if today's numbers are hit", () => {
  // Oct 19-23 as logged by Friday afternoon: 40, 0, 0, 14, 48 requests.
  const days = dayRange("2026-10-19", "2026-10-25");
  const sent = [40, 0, 0, 14, 48];
  const entries = new Map<string, LedgerEntry>(
    sent.map((connectionRequests, i) => [
      days[i],
      entry(days[i], { connectionRequests }),
    ]),
  );
  const hours = [5.6, 5.5, 4.6, 5.3, 3.3];
  const data = assembleLedger(
    days,
    entries,
    new Map(hours.map((h, i) => [days[i], h])),
    "2026-10-23",
    "2026-10-19",
    [
      {
        weekStart: "2026-10-19",
        reachouts: 200,
        hours: 55,
        emails: 0,
        connectionRequests: 200,
      },
    ],
  );
  const friday = data.days[4];
  expect(friday.targets).toEqual({
    outreach: { kind: "channels", emails: 0, connectionRequests: 59 },
    hours: 13.6,
  });
  // 146 - 59 = 87 left: 58 Saturday, 29 Sunday. Hours: 55 - 21 - 13.6 = 20.4.
  expect(friday.weekendPlan).toEqual([
    {
      day: "2026-10-24",
      weekdayLabel: "Sat",
      bars: {
        outreach: { kind: "channels", emails: 0, connectionRequests: 58 },
        hours: 13.6,
      },
    },
    {
      day: "2026-10-25",
      weekdayLabel: "Sun",
      bars: {
        outreach: { kind: "channels", emails: 0, connectionRequests: 29 },
        hours: 6.8,
      },
    },
  ]);
  // Only today plans ahead, and past days never do.
  expect(
    data.days.filter((day) => day.weekendPlan).map((day) => day.day),
  ).toEqual(["2026-10-23"]);
  // Sending more than today's bar lowers the plan; it never raises it.
  const ahead = reassembleLedger(data, {
    "2026-10-23": { connectionRequests: 80 },
  });
  expect(ahead.days[4].weekendPlan?.map((day) => day.bars.outreach)).toEqual([
    { kind: "channels", emails: 0, connectionRequests: 44 }, // 66 left / 1.5
    { kind: "channels", emails: 0, connectionRequests: 22 },
  ]);
});

test("a catch-up weekend day never asks more hours than its 8am-11pm window could count", () => {
  // The live week after Friday: 102 of 200 requests, 27.1 of 55 hours.
  const days = dayRange("2026-10-19", "2026-10-25");
  const sent = [40, 0, 0, 14, 48];
  const hours = [5.6, 5.5, 4.6, 5.3, 6.1];
  const assemble = (today: string) =>
    assembleLedger(
      days,
      new Map(
        sent.map((connectionRequests, i) => [
          days[i],
          entry(days[i], { connectionRequests }),
        ]),
      ),
      new Map(hours.map((h, i) => [days[i], h])),
      today,
      "2026-10-19",
      [
        {
          weekStart: "2026-10-19",
          reachouts: 200,
          hours: 55,
          emails: 0,
          connectionRequests: 200,
        },
      ],
    );
  const saturday = assemble("2026-10-24").days[5];
  // 27.9 h left x 2/3 is 18.6, more than a day can count; requests stay uncapped.
  expect(saturday.catchUp).toEqual({
    outreach: { kind: "channels", emails: 0, connectionRequests: 66 },
    hours: 15,
  });
  // Hitting Saturday's 15 leaves 12.9 for Sunday, under the limit.
  expect(saturday.weekendPlan?.map((day) => day.bars.hours)).toEqual([12.9]);
  // An empty Saturday leaves 27.9 for Sunday, which still asks only 15.
  const sunday = assemble("2026-10-25").days[6];
  expect(sunday.catchUp).toEqual({
    outreach: { kind: "channels", emails: 0, connectionRequests: 98 },
    hours: 15,
  });
});
