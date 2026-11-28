import { expect, test } from "bun:test";
import {
  catchUpBar,
  dailyOutreachBar,
  isWeekday,
  outreachProgress,
  weekdaysLeft,
} from "@/lib/outreach-pace";
import { dayRange } from "@/lib/ledger";

// Week of Mon 2026-10-05 .. Sun 2026-10-11.
const WEEK = dayRange("2026-10-05", "2026-10-11");
// The week the owner asked about: Mon 2026-10-19 .. Sun 2026-10-25.
const OCT_19 = dayRange("2026-10-19", "2026-10-25");
const HOURS = { decimals: 1, plan: "week" } as const;

test("goals are planned Monday to Friday", () => {
  expect(WEEK.map(isWeekday)).toEqual([
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ]);
  expect(WEEK.map(weekdaysLeft)).toEqual([5, 4, 3, 2, 1, 0, 0]);
});

test("the reported Friday: 146 left of 200 spreads 59, 58, 29 over Fri, Sat, half a Sunday", () => {
  const [, , , , friday, saturday, sunday] = OCT_19;
  expect(catchUpBar(200, 54, friday)).toBe(59); // 146 / 2.5 = 58.4
  expect(catchUpBar(200, 54 + 59, saturday)).toBe(58); // 87 / 1.5
  expect(catchUpBar(200, 54 + 59 + 58, sunday)).toBe(29); // everything left
});

test("the reported week, day by day, never piles onto Friday", () => {
  // Logged Oct 19-22: 40, 0, 0, 14. Production asked 40, 40, 54, 80, 146.
  const logged = [40, 0, 0, 14];
  const bars: number[] = [];
  let earlier = 0;
  for (const [i, day] of OCT_19.slice(0, 5).entries()) {
    bars.push(catchUpBar(200, earlier, day));
    earlier += logged[i] ?? 0;
  }
  expect(bars).toEqual([40, 40, 40, 46, 59]);
});

test("a weekday asks the planned pace while behind, more only once the even share is higher", () => {
  expect(catchUpBar(200, 0, OCT_19[0])).toBe(40); // fresh Monday: 200 / 5, the weekend is not planned
  expect(catchUpBar(200, 40, OCT_19[2])).toBe(40); // 160 left Wed: even share 35.6 < plan 40
  expect(catchUpBar(200, 40, OCT_19[3])).toBe(46); // 160 left Thu: 160 / 3.5 = 45.7
  expect(catchUpBar(150, 0, "2026-10-09")).toBe(60); // Friday, nothing sent: 150 / 2.5
});

test("on pace or ahead keeps the weekday split and leaves the weekend at 0", () => {
  expect(catchUpBar(150, 0, "2026-10-05")).toBe(30); // Monday: 150 / 5
  expect(catchUpBar(150, 41, "2026-10-08")).toBe(32); // 109 left Thu: 109 / 3.5 = 31.1 > plan 30
  expect(catchUpBar(150, 100, "2026-10-08")).toBe(25); // 50 / 2, ahead of plan
  expect(catchUpBar(150, 160, "2026-10-08")).toBe(0);
  expect(catchUpBar(150, 150, "2026-10-10")).toBe(0);
  expect(catchUpBar(150, 150, "2026-10-11")).toBe(0);
});

test("a weekend catches up: Saturday a full day, Sunday everything left", () => {
  expect(catchUpBar(150, 0, "2026-10-10")).toBe(100); // 150 / 1.5
  expect(catchUpBar(150, 0, "2026-10-11")).toBe(150); // Saturday skipped: no cap
});

test("hours plan on every day, Sunday counting half, rounded up to a tenth", () => {
  const [, , , , friday] = OCT_19;
  expect(catchUpBar(55, 0, "2026-10-05", HOURS)).toBe(8.5); // fresh Monday: 55 / 6.5 = 8.46
  expect(catchUpBar(55, 9.5, "2026-10-07", HOURS)).toBe(10.2); // Wednesday: 45.5 / 4.5
  expect(catchUpBar(55, 21, friday, HOURS)).toBe(13.6); // the reported Friday: 34 / 2.5
  expect(catchUpBar(55, 30, "2026-10-10", HOURS)).toBe(16.7); // Saturday: 25 / 1.5
  expect(catchUpBar(55, 50, "2026-10-11", HOURS)).toBe(5); // Sunday: what is left
  expect(catchUpBar(55, 20, "2026-10-07", HOURS)).toBe(7.8); // 35 / 4.5: hours have no weekday floor
});

test("hitting every bar exactly lands the week on its goal", () => {
  for (const goal of [1, 7, 99, 100, 146, 150, 151, 200, 999]) {
    for (const start of [0, Math.floor(goal / 3), goal - 1]) {
      // `start` sent on Monday, then exactly each bar from Tuesday on.
      let logged = start;
      for (const day of WEEK.slice(1)) {
        logged += catchUpBar(goal, logged, day);
      }
      expect(logged).toBe(goal);
    }
  }
  let hours = 0;
  for (const day of WEEK) hours += catchUpBar(55, hours, day, HOURS);
  expect(hours).toBeGreaterThanOrEqual(55);
  expect(hours).toBeLessThan(55 + 0.1 * 7);
});

test("being further behind never lowers today's bar", () => {
  for (const day of WEEK) {
    for (const plan of ["weekdays", "week"] as const) {
      let previous = Number.POSITIVE_INFINITY;
      for (let logged = 0; logged <= 210; logged += 1) {
        const bar = catchUpBar(200, logged, day, { plan });
        expect(bar).toBeLessThanOrEqual(previous);
        expect(bar).toBeLessThanOrEqual(Math.max(0, 200 - logged));
        previous = bar;
      }
    }
  }
});

test("invalid inputs crash instead of producing a bar", () => {
  expect(() => catchUpBar(-1, 0, "2026-10-05")).toThrow();
  expect(() => catchUpBar(150, Number.NaN, "2026-10-05")).toThrow();
  expect(() => catchUpBar(150, 0, "2026-13-05")).toThrow();
});

test("a channel goal paces each channel on its own, weekends included", () => {
  const goal = {
    kind: "channels",
    emails: 100,
    connectionRequests: 50,
  } as const;
  expect(
    dailyOutreachBar(
      goal,
      { touches: 0, emails: 40, connectionRequests: 0, warmReachouts: 0 },
      "2026-10-08",
    ),
  ).toEqual({
    kind: "channels",
    emails: 20, // 60 left Thu: plan 20 beats 60 / 3.5
    connectionRequests: 15, // 50 left Thu: 50 / 3.5 = 14.3 beats plan 10
  });
  expect(
    dailyOutreachBar(
      goal,
      { touches: 0, emails: 85, connectionRequests: 50, warmReachouts: 0 },
      "2026-10-10",
    ),
  ).toEqual({ kind: "channels", emails: 10, connectionRequests: 0 });
  expect(
    dailyOutreachBar(
      { kind: "touches", touches: 150 },
      { touches: 42, emails: 0, connectionRequests: 0, warmReachouts: 0 },
      "2026-10-08",
    ),
  ).toEqual({ kind: "touches", touches: 31 }); // 108 / 3.5 = 30.9
});

test("progress caps each channel so one cannot cover for the other", () => {
  const bar = { kind: "channels", emails: 20, connectionRequests: 10 } as const;
  expect(
    outreachProgress({ touches: 30, emails: 30, connectionRequests: 0, warmReachouts: 0 }, bar),
  ).toBeCloseTo(20 / 30, 10);
  expect(
    outreachProgress({ touches: 30, emails: 20, connectionRequests: 10, warmReachouts: 0 }, bar),
  ).toBe(1);
  expect(
    outreachProgress(
      { touches: 12, emails: 0, connectionRequests: 0, warmReachouts: 0 },
      { kind: "touches", touches: 54 },
    ),
  ).toBeCloseTo(12 / 54, 10);
  // A bar of zero means you are ahead of pace: met.
  expect(
    outreachProgress(
      { touches: 0, emails: 0, connectionRequests: 0, warmReachouts: 0 },
      { kind: "touches", touches: 0 },
    ),
  ).toBe(1);
  expect(
    outreachProgress(
      { touches: 0, emails: 0, connectionRequests: 0, warmReachouts: 0 },
      { kind: "channels", emails: 0, connectionRequests: 0 },
    ),
  ).toBe(1);
});
