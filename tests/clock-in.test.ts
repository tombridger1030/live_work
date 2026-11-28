import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLOCK_IN_SINCE,
  LATE_ALLOWANCE,
  clockInDue,
  clockInDues,
  firstArrivals,
  markClockIns,
} from "@/lib/clock-in";
import { assembleLedger, dayRange, reassembleLedger } from "@/lib/ledger";
import { applyLedgerOverrides } from "@/lib/ledger-overrides";
import { readLatestMirror } from "@/lib/mirror";
import { archivePath, type archiveIO } from "@/lib/mirror-archive";
import { mirrorLedgerForToday } from "@/lib/mirror-ledger";
import { emptyPlanDoc, type BlockKind, type PlanBlock } from "@/lib/plan";
import { readClockInDues } from "@/lib/plan-store";

const inRange = (days: string[]) => days.map((day) => ({ day, inRange: true }));
const at = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const block = (day: string, start: string, kind: BlockKind = "work"): PlanBlock =>
  ({ id: `${day}-${start}-${kind}`, day, start: at(start), end: at(start) + 60, title: "private title", kind, timer: false });

let priorTimeZone: string | undefined;
beforeEach(() => {
  priorTimeZone = process.env.WORK_LIVE_TIME_ZONE;
  process.env.WORK_LIVE_TIME_ZONE = "UTC";
});
afterEach(() => {
  if (priorTimeZone === undefined) delete process.env.WORK_LIVE_TIME_ZONE;
  else process.env.WORK_LIVE_TIME_ZONE = priorTimeZone;
});

// 2026-12-01 is a Tuesday, 2026-12-05 a Saturday, 2026-12-06 a Sunday.
test("from Nov 28 the deadline is the first planned work block, capped at 7:15 on weekdays and 9:15 on weekends", () => {
  const dues = clockInDues([
    block("2026-12-01", "08:00"),
    block("2026-12-01", "06:30"),
    block("2026-12-02", "08:00"),
    block("2026-12-03", "06:00", "away"),
    block("2026-12-03", "07:00", "drift"),
    block("2026-12-05", "08:45"),
    block("2026-12-06", "10:00"),
  ]);
  const dueOn = (day: string) => dues.get(day) ?? clockInDue(day);
  expect(dueOn("2026-12-01")).toBe("06:30");
  expect(dueOn("2026-12-02")).toBe("07:15");
  expect(dueOn("2026-12-03")).toBe("07:15"); // away and drift are not at the desk
  expect(dueOn("2026-12-04")).toBe("07:15"); // nothing planned
  expect(dueOn("2026-12-05")).toBe("08:45");
  expect(dueOn("2026-12-06")).toBe("09:15");
  expect(dueOn("2026-11-28")).toBe("09:15"); // first day of the rule, a Saturday with nothing planned
});

test("a work block planned before capture starts is due when capture starts, so on time stays possible", () => {
  expect(clockInDue("2026-12-01", at("05:30"))).toBe("06:00");
  expect(markClockIns(inRange(["2026-12-01"]), new Map([["2026-12-01", "06:00"]]), "2026-12-01", clockInDues([block("2026-12-01", "05:30")]))
    .marks.get("2026-12-01")?.status).toBe("on_time");
});

test("days before Nov 28 keep their fixed deadline whatever the Plan says", () => {
  expect(clockInDue("2026-11-24")).toBe("06:15");
  for (const day of ["2026-11-25", "2026-11-26", "2026-11-27"]) {
    expect(clockInDue(day)).toBe("06:05");
    expect(clockInDues([block(day, "07:00")]).get(day)).toBe("06:05");
  }
  const { marks, record } = markClockIns(
    inRange(["2026-11-24", "2026-11-25"]),
    new Map([["2026-11-24", "06:10"], ["2026-11-25", "06:10"]]),
    "2026-11-25",
  );
  expect(marks.get("2026-11-24")).toEqual({ status: "on_time", arrivedAt: "06:10", due: "06:15", minutesLate: 0, offense: false });
  expect(marks.get("2026-11-25")).toEqual({ status: "late", arrivedAt: "06:10", due: "06:05", minutesLate: 5, offense: false });
  expect(record.onTimeStreak).toBe(0);
});

test("firstArrivals takes the first frame at the desk after the morning start", () => {
  const arrivals = firstArrivals([
    { capturedAt: "2026-12-01T06:20:03.000Z", present: true },
    { capturedAt: "2026-12-01T06:10:02.000Z", present: false }, // away
    { capturedAt: "2026-12-01T00:30:00.000Z", present: true }, // last night's tail
    { capturedAt: "2026-12-02T06:05:04.000Z", present: true }, // 6:05 sharp
  ]);
  expect(Object.fromEntries(arrivals)).toEqual({ "2026-12-01": "06:20", "2026-12-02": "06:05" });
});

test("the deadline is on time, a minute later is late, a day seen without you is a no-show, and an unseen day has no mark", () => {
  const { marks } = markClockIns(
    inRange(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]),
    new Map([["2026-12-01", "06:30"], ["2026-12-02", "07:16"], ["2026-12-03", null], ["2026-12-05", "10:30"]]),
    "2026-12-05",
    clockInDues([block("2026-12-01", "06:30")]),
  );
  expect(marks.get("2026-12-01")).toEqual({ status: "on_time", arrivedAt: "06:30", due: "06:30", minutesLate: 0, offense: false });
  expect(marks.get("2026-12-02")).toEqual({ status: "late", arrivedAt: "07:16", due: "07:15", minutesLate: 1, offense: false });
  expect(marks.get("2026-12-03")).toEqual({ status: "no_show", arrivedAt: null, due: "07:15", minutesLate: 0, offense: true });
  expect(marks.has("2026-12-04")).toBe(false);
  expect(marks.get("2026-12-05")).toMatchObject({ due: "09:15", minutesLate: 75 });
});

test("the late clock-in after the allowance inside 30 days is an offense, and old ones age out", () => {
  const days = dayRange("2026-12-01", "2027-01-15");
  const arrivals = new Map<string, string | null>(days.map((day) => [day, "06:00"]));
  for (const late of ["2026-12-01", "2026-12-10", "2026-12-20", "2027-01-05"]) arrivals.set(late, "09:40");
  const { marks, record } = markClockIns(inRange(days), arrivals, "2027-01-15");

  expect(LATE_ALLOWANCE).toBe(2);
  expect(marks.get("2026-12-01")?.offense).toBe(false);
  expect(marks.get("2026-12-10")?.offense).toBe(false);
  expect(marks.get("2026-12-20")?.offense).toBe(true); // third in 30 days
  expect(marks.get("2027-01-05")?.offense).toBe(true); // Dec 1 aged out, but Dec 10, Dec 20 and this make 3
  arrivals.set("2026-12-10", "06:00");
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
    new Map([[before, null], ["2026-12-01", "06:00"]]),
    "2026-12-02",
  );
  expect(marks.has(before)).toBe(false);
  expect(marks.get("2026-12-02")).toEqual({ status: "waiting", arrivedAt: null, due: "07:15", minutesLate: 0, offense: false });
  expect(record).toMatchObject({ offensesInWindow: 0, onTimeStreak: 1, noShowsInWindow: 0 });
});

test("the Ledger carries clock-ins and their Plan deadlines through owner edits and the mirror's day roll-over", () => {
  const days = dayRange("2026-11-30", "2026-12-06");
  const ledger = assembleLedger(days, new Map(), new Map(), "2026-12-03", "2026-11-30", [], undefined,
    new Map([["2026-11-30", "06:00"], ["2026-12-01", "06:45"], ["2026-12-02", null], ["2026-12-03", "06:02"]]),
    clockInDues([block("2026-12-01", "06:30")]));
  expect(ledger.days.find((day) => day.day === "2026-12-01")?.clockIn).toMatchObject({ status: "late", due: "06:30", minutesLate: 15 });
  expect(ledger.days.find((day) => day.day === "2026-12-02")?.clockIn?.status).toBe("no_show");
  expect(ledger.clockIn).toMatchObject({ lateInWindow: 1, offensesInWindow: 1, onTimeStreak: 1 });

  const edited = applyLedgerOverrides(ledger, { days: { "2026-12-01": { reachouts: 5 } }, weeks: {} });
  expect(edited.days.map((day) => day.clockIn)).toEqual(ledger.days.map((day) => day.clockIn));
  expect(reassembleLedger(ledger, { "2026-12-02": { reachouts: 3 } }).clockIn).toEqual(ledger.clockIn);

  expect(reassembleLedger(ledger, { "2026-12-01": { reachouts: 3 } }).days.find((day) => day.day === "2026-12-01")?.clockIn?.due).toBe("06:30");

  const rolled = mirrorLedgerForToday(ledger, "2026-12-04");
  expect(rolled.days.find((day) => day.day === "2026-12-03")?.clockIn?.arrivedAt).toBe("06:02");
  expect(rolled.days.find((day) => day.day === "2026-12-01")?.clockIn?.due).toBe("06:30");
  expect(rolled.clockIn).toEqual({ ...ledger.clockIn, onTimeStreak: rolled.clockIn.onTimeStreak });
  expect(rolled.days.find((day) => day.day === "2026-12-04")?.clockIn?.status).toBe("waiting");
});

test("the deployed Ledger reads clock-ins from each day's published frames when the Mac publishes none", async () => {
  const frame = (id: string, capturedAt: string, present: boolean) => ({ id, capturedAt, present });
  const doc = (day: string, frames: ReturnType<typeof frame>[]) =>
    JSON.stringify({ publishedAt: `${day}T23:00:00Z`, data: { viewDay: day, hourlyFrames: { 6: frames }, settings: { paused: false } } });
  const objects = new Map<string, string>([
    [archivePath("2026-12-01"), doc("2026-12-01", [frame("a", "2026-12-01T06:05:00Z", false), frame("b", "2026-12-01T07:40:00Z", true)])],
    [archivePath("2026-12-02"), doc("2026-12-02", [frame("c", "2026-12-02T06:05:00Z", false)])],
  ]);
  // Published by an older Mac: a Ledger with no clock-in marks at all.
  const ledger = assembleLedger(dayRange("2026-11-30", "2026-12-06"), new Map(), new Map(), "2026-12-03", "2026-11-30");
  objects.set("mirror/dashboard.json", JSON.stringify({
    publishedAt: "2026-12-03T20:00:00Z",
    data: { viewDay: "2026-12-03", hourlyFrames: { 6: [frame("d", "2026-12-03T06:00:00Z", true)] }, settings: { paused: false }, latest: null },
    ledger,
  }));
  const io = { read: async (path: string) => (objects.has(path) ? new Response(objects.get(path)) : null) } as unknown as typeof archiveIO;

  const latest = await readLatestMirror(new Date("2026-12-03T20:00:00Z"), io);
  const marks = Object.fromEntries(latest!.ledger!.days.filter((day) => day.clockIn).map((day) => [day.day, day.clockIn!.status]));
  expect(marks).toEqual({ "2026-11-30": "no_show", "2026-12-01": "late", "2026-12-02": "no_show", "2026-12-03": "on_time" });
  expect(latest!.ledger!.clockIn).toMatchObject({ lateInWindow: 1, offensesInWindow: 2, noShowsInWindow: 2 });
});

test("the deployed site judges each day and the viewed day by the saved Plan, and only its deadlines reach the payload", async () => {
  const priorDataDir = process.env.WORK_LIVE_DATA_DIR;
  const dataDir = await mkdtemp(path.join(tmpdir(), "clock-in-plan-"));
  process.env.WORK_LIVE_DATA_DIR = dataDir;
  try {
    await writeFile(path.join(dataDir, "plan.json"), JSON.stringify({
      ...emptyPlanDoc(),
      blocks: [block("2026-12-09", "06:30"), block("2026-12-10", "06:30"), block("2026-12-10", "06:00", "away")],
    }));
    const frame = (id: string, capturedAt: string) => ({ id, capturedAt, present: true });
    const doc = (day: string, frames: ReturnType<typeof frame>[]) =>
      JSON.stringify({ publishedAt: `${day}T23:00:00Z`, data: { viewDay: day, hourlyFrames: { 6: frames }, settings: { paused: false } } });
    // A week of its own: the deployed read keeps finished days' frames warm across reads.
    const objects = new Map<string, string>([
      [archivePath("2026-12-08"), doc("2026-12-08", [frame("a", "2026-12-08T06:50:00Z")])],
      [archivePath("2026-12-09"), doc("2026-12-09", [frame("b", "2026-12-09T06:50:00Z")])],
    ]);
    // Published by a Mac that held every day to 6:05 and never read the Plan.
    const ledger = assembleLedger(dayRange("2026-12-07", "2026-12-13"), new Map(), new Map(), "2026-12-10", "2026-12-07");
    objects.set("mirror/dashboard.json", JSON.stringify({
      publishedAt: "2026-12-10T20:00:00Z",
      data: { viewDay: "2026-12-10", hourlyFrames: { 6: [frame("c", "2026-12-10T06:40:00Z")] }, settings: { paused: false }, latest: null },
      ledger,
    }));
    const io = { read: async (pathname: string) => (objects.has(pathname) ? new Response(objects.get(pathname)) : null) } as unknown as typeof archiveIO;

    const latest = await readLatestMirror(new Date("2026-12-10T20:00:00Z"), io);
    const marks = Object.fromEntries(latest!.ledger!.days.filter((day) => day.clockIn).map((day) => [day.day, [day.clockIn!.status, day.clockIn!.due]]));
    expect(marks["2026-12-08"]).toEqual(["on_time", "07:15"]);
    expect(marks["2026-12-09"]).toEqual(["late", "06:30"]);
    expect(marks["2026-12-10"]).toEqual(["late", "06:30"]);
    expect(latest!.data.clockInDue).toBe("06:30");
    expect(JSON.stringify(latest)).not.toContain("private title");
  } finally {
    if (priorDataDir === undefined) delete process.env.WORK_LIVE_DATA_DIR;
    else process.env.WORK_LIVE_DATA_DIR = priorDataDir;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("an unreadable Plan leaves every day at its cap instead of failing the read", async () => {
  const priorDataDir = process.env.WORK_LIVE_DATA_DIR;
  const dataDir = await mkdtemp(path.join(tmpdir(), "clock-in-plan-"));
  process.env.WORK_LIVE_DATA_DIR = dataDir;
  try {
    await writeFile(path.join(dataDir, "plan.json"), "{not json");
    const dues = await readClockInDues();
    expect(dues.size).toBe(0);
    expect(dues.get("2026-12-01") ?? clockInDue("2026-12-01")).toBe("07:15");
  } finally {
    if (priorDataDir === undefined) delete process.env.WORK_LIVE_DATA_DIR;
    else process.env.WORK_LIVE_DATA_DIR = priorDataDir;
    await rm(dataDir, { recursive: true, force: true });
  }
});
