import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  CLOCK_IN_DUE,
  CLOCK_IN_SINCE,
  LATE_ALLOWANCE,
  clockInDue,
  firstArrivals,
  markClockIns,
  minuteOfClock,
} from "@/lib/clock-in";
import { assembleLedger, dayRange, reassembleLedger } from "@/lib/ledger";
import { applyLedgerOverrides } from "@/lib/ledger-overrides";
import { readLatestMirror } from "@/lib/mirror";
import { archivePath, type archiveIO } from "@/lib/mirror-archive";
import { mirrorLedgerForToday } from "@/lib/mirror-ledger";
import { quietHourEnd } from "@/lib/time";

const inRange = (days: string[]) => days.map((day) => ({ day, inRange: true }));

let priorTimeZone: string | undefined;
beforeEach(() => {
  priorTimeZone = process.env.WORK_LIVE_TIME_ZONE;
  process.env.WORK_LIVE_TIME_ZONE = "UTC";
});
afterEach(() => {
  if (priorTimeZone === undefined) delete process.env.WORK_LIVE_TIME_ZONE;
  else process.env.WORK_LIVE_TIME_ZONE = priorTimeZone;
});

test("capture starts before the clock-in so an on-time arrival is visible", () => {
  expect(quietHourEnd * 60).toBeLessThan(minuteOfClock(CLOCK_IN_DUE));
});

test("the deadline moved from 6:15 to 5:45 on Nov 25 without rejudging Nov 24", () => {
  expect(clockInDue("2026-11-24")).toBe("06:15");
  expect(clockInDue("2026-11-25")).toBe("05:45");
  expect(clockInDue("2027-03-01")).toBe(CLOCK_IN_DUE);
  const { marks, record } = markClockIns(
    inRange(["2026-11-24", "2026-11-25"]),
    new Map([["2026-11-24", "06:05"], ["2026-11-25", "06:05"]]),
    "2026-11-25",
  );
  expect(marks.get("2026-11-24")).toEqual({ status: "on_time", arrivedAt: "06:05", due: "06:15", minutesLate: 0, offense: false });
  expect(marks.get("2026-11-25")).toEqual({ status: "late", arrivedAt: "06:05", due: "05:45", minutesLate: 20, offense: false });
  expect(record.onTimeStreak).toBe(0);
});

test("firstArrivals takes the first frame at the desk after the morning start", () => {
  const arrivals = firstArrivals([
    { capturedAt: "2026-12-01T05:50:03.000Z", present: true },
    { capturedAt: "2026-12-01T05:40:02.000Z", present: false }, // away
    { capturedAt: "2026-12-01T04:30:00.000Z", present: true }, // last night's tail
    { capturedAt: "2026-12-02T05:45:04.000Z", present: true }, // 5:45 sharp
  ]);
  expect(Object.fromEntries(arrivals)).toEqual({ "2026-12-01": "05:50", "2026-12-02": "05:45" });
});

test("5:45 is on time, a minute later is late, a day seen without you is a no-show, and an unseen day has no mark", () => {
  const { marks } = markClockIns(
    inRange(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]),
    new Map([["2026-12-01", "05:45"], ["2026-12-02", "05:46"], ["2026-12-03", null], ["2026-12-05", "07:00"]]),
    "2026-12-05",
  );
  expect(marks.get("2026-12-01")).toEqual({ status: "on_time", arrivedAt: "05:45", due: "05:45", minutesLate: 0, offense: false });
  expect(marks.get("2026-12-02")).toEqual({ status: "late", arrivedAt: "05:46", due: "05:45", minutesLate: 1, offense: false });
  expect(marks.get("2026-12-03")).toEqual({ status: "no_show", arrivedAt: null, due: "05:45", minutesLate: 0, offense: true });
  expect(marks.has("2026-12-04")).toBe(false);
  expect(marks.get("2026-12-05")?.minutesLate).toBe(75);
});

test("the late clock-in after the allowance inside 30 days is an offense, and old ones age out", () => {
  const days = dayRange("2026-12-01", "2027-01-15");
  const arrivals = new Map<string, string | null>(days.map((day) => [day, "05:30"]));
  for (const late of ["2026-12-01", "2026-12-10", "2026-12-20", "2027-01-05"]) arrivals.set(late, "06:40");
  const { marks, record } = markClockIns(inRange(days), arrivals, "2027-01-15");

  expect(LATE_ALLOWANCE).toBe(2);
  expect(marks.get("2026-12-01")?.offense).toBe(false);
  expect(marks.get("2026-12-10")?.offense).toBe(false);
  expect(marks.get("2026-12-20")?.offense).toBe(true); // third in 30 days
  expect(marks.get("2027-01-05")?.offense).toBe(true); // Dec 1 aged out, but Dec 10, Dec 20 and this make 3
  arrivals.set("2026-12-10", "05:30");
  expect(markClockIns(inRange(days), arrivals, "2027-01-15").marks.get("2027-01-05")?.offense).toBe(false);
  expect(record.lateInWindow).toBe(2); // Dec 20 and Jan 5 fall in Dec 17..Jan 15
  expect(record.slidesLeft).toBe(0);
  expect(record.onTimeStreak).toBe(10); // Jan 6..Jan 15
});

test("today waits without an offense, and days before the rule carry no mark", () => {
  const before = "2026-11-20";
  expect(before < CLOCK_IN_SINCE).toBe(true);
  const { marks, record } = markClockIns(
    inRange([before, "2026-12-01", "2026-12-02"]),
    new Map([[before, null], ["2026-12-01", "05:35"]]),
    "2026-12-02",
  );
  expect(marks.has(before)).toBe(false);
  expect(marks.get("2026-12-02")).toEqual({ status: "waiting", arrivedAt: null, due: "05:45", minutesLate: 0, offense: false });
  expect(record).toMatchObject({ offensesInWindow: 0, onTimeStreak: 1, noShowsInWindow: 0 });
});

test("the Ledger carries clock-ins through owner edits and the mirror's day roll-over", () => {
  const days = dayRange("2026-11-30", "2026-12-06");
  const ledger = assembleLedger(days, new Map(), new Map(), "2026-12-03", "2026-11-30", [], undefined,
    new Map([["2026-11-30", "05:40"], ["2026-12-01", "06:45"], ["2026-12-02", null], ["2026-12-03", "05:42"]]));
  expect(ledger.days.find((day) => day.day === "2026-12-02")?.clockIn?.status).toBe("no_show");
  expect(ledger.clockIn).toMatchObject({ lateInWindow: 1, offensesInWindow: 1, onTimeStreak: 1 });

  const edited = applyLedgerOverrides(ledger, { days: { "2026-12-01": { reachouts: 5 } }, weeks: {} });
  expect(edited.days.map((day) => day.clockIn)).toEqual(ledger.days.map((day) => day.clockIn));
  expect(reassembleLedger(ledger, { "2026-12-02": { reachouts: 3 } }).clockIn).toEqual(ledger.clockIn);

  const rolled = mirrorLedgerForToday(ledger, "2026-12-04");
  expect(rolled.days.find((day) => day.day === "2026-12-03")?.clockIn?.arrivedAt).toBe("05:42");
  expect(rolled.days.find((day) => day.day === "2026-12-04")?.clockIn?.status).toBe("waiting");
});

test("the deployed Ledger reads clock-ins from each day's published frames when the Mac publishes none", async () => {
  const frame = (id: string, capturedAt: string, present: boolean) => ({ id, capturedAt, present });
  const doc = (day: string, frames: ReturnType<typeof frame>[]) =>
    JSON.stringify({ publishedAt: `${day}T23:00:00Z`, data: { viewDay: day, hourlyFrames: { 6: frames }, settings: { paused: false } } });
  const objects = new Map<string, string>([
    [archivePath("2026-12-01"), doc("2026-12-01", [frame("a", "2026-12-01T05:45:00Z", false), frame("b", "2026-12-01T06:40:00Z", true)])],
    [archivePath("2026-12-02"), doc("2026-12-02", [frame("c", "2026-12-02T05:45:00Z", false)])],
  ]);
  // Published by an older Mac: a Ledger with no clock-in marks at all.
  const ledger = assembleLedger(dayRange("2026-11-30", "2026-12-06"), new Map(), new Map(), "2026-12-03", "2026-11-30");
  objects.set("mirror/dashboard.json", JSON.stringify({
    publishedAt: "2026-12-03T20:00:00Z",
    data: { viewDay: "2026-12-03", hourlyFrames: { 5: [frame("d", "2026-12-03T05:40:00Z", true)] }, settings: { paused: false }, latest: null },
    ledger,
  }));
  const io = { read: async (path: string) => (objects.has(path) ? new Response(objects.get(path)) : null) } as unknown as typeof archiveIO;

  const latest = await readLatestMirror(new Date("2026-12-03T20:00:00Z"), io);
  const marks = Object.fromEntries(latest!.ledger!.days.filter((day) => day.clockIn).map((day) => [day.day, day.clockIn!.status]));
  expect(marks).toEqual({ "2026-11-30": "no_show", "2026-12-01": "late", "2026-12-02": "no_show", "2026-12-03": "on_time" });
  expect(latest!.ledger!.clockIn).toMatchObject({ lateInWindow: 1, offensesInWindow: 2, noShowsInWindow: 2 });
});
