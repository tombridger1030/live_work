import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  chromiumTimeToMs,
  discoverHistoryProfiles,
  readHistoryVisits,
  safariTimeToMs,
  searchQuery,
  type HistoryProfile,
} from "@/lib/activity-browsers";
import { activityDay } from "@/lib/activity-schema";
import {
  addSafariVisits,
  chromiumMicros,
  openSafariHistory,
  safariSeconds,
  writeChromiumHistory,
} from "./activity-history-fixtures";

let home: string;
let temp: string;
const asideFile = () => path.join(home, "Library/Application Support/Aside/Default/History");
const safariFile = () => path.join(home, "Library/Safari/History.db");

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "activity-browsers-home-"));
  temp = mkdtempSync(path.join(tmpdir(), "activity-browsers-temp-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(temp, { recursive: true, force: true });
});

describe("timestamps", () => {
  test("converts Chromium microseconds since 1601 and Safari seconds since 2001 to UTC", () => {
    const iso = "2026-12-03T17:04:05.678Z";
    expect(new Date(chromiumTimeToMs(chromiumMicros(iso))).toISOString()).toBe(iso);
    expect(new Date(safariTimeToMs(safariSeconds(iso))).toISOString()).toBe(iso);
    expect(new Date(chromiumTimeToMs(0)).toISOString()).toBe("1601-01-01T00:00:00.000Z");
    expect(new Date(safariTimeToMs(0)).toISOString()).toBe("2001-01-01T00:00:00.000Z");
  });

  test("files an instant under its local day, including in a half-hour time zone", () => {
    expect(activityDay(new Date("2026-12-03T06:59:59.999Z"))).toBe("2026-12-02");
    expect(activityDay(new Date("2026-12-03T07:00:00.000Z"))).toBe("2026-12-03");
    const saved = process.env.WORK_LIVE_TIME_ZONE;
    process.env.WORK_LIVE_TIME_ZONE = "Asia/Kolkata";
    try {
      expect(activityDay(new Date("2026-12-03T18:29:59.999Z"))).toBe("2026-12-03");
      expect(activityDay(new Date("2026-12-03T18:30:00.000Z"))).toBe("2026-12-04");
    } finally {
      if (saved === undefined) delete process.env.WORK_LIVE_TIME_ZONE;
      else process.env.WORK_LIVE_TIME_ZONE = saved;
    }
  });
});

describe("searchQuery", () => {
  test.each([
    ["https://www.google.com/search?q=bun+sqlite&oq=bun", "bun sqlite"],
    ["https://www.google.ca/search?q=vancouver%20rain", "vancouver rain"],
    ["https://www.youtube.com/results?search_query=lofi+mix", "lofi mix"],
    ["https://x.com/search?q=%23buildinpublic&src=typed_query", "#buildinpublic"],
    ["https://github.com/search?q=repo%3Aoven-sh%2Fbun+wal&type=code", "repo:oven-sh/bun wal"],
    ["https://www.perplexity.ai/search?q=sqlite+wal+copy", "sqlite wal copy"],
  ])("reads the query from %s", (url, query) => {
    expect(searchQuery(new URL(url))).toBe(query);
  });

  test.each([
    "https://www.google.com/maps?q=coffee",
    "https://www.youtube.com/watch?v=abc",
    "https://x.com/home",
    "https://www.google.com/search?q=%20%20",
    "https://notgoogle.com/search?q=x",
    "https://www.perplexity.ai/search/some-thread-slug",
  ])("returns null for %s", (url) => {
    expect(searchQuery(new URL(url))).toBeNull();
  });
});

describe("discoverHistoryProfiles", () => {
  test("finds each Chromium profile and Safari, and skips browsers that are not installed", () => {
    writeChromiumHistory(asideFile(), []);
    writeChromiumHistory(path.join(home, "Library/Application Support/Google/Chrome/Profile 3/History"), []);
    mkdirSync(path.join(home, "Library/Application Support/Google/Chrome/Crashpad"), { recursive: true });
    openSafariHistory(safariFile()).close();

    expect(discoverHistoryProfiles(home).map(({ browser, profile }) => `${browser}/${profile}`)).toEqual([
      "aside/Default",
      "chrome/Profile 3",
      "safari/default",
    ]);
  });

  test("returns nothing for a home with no browsers", () => {
    expect(discoverHistoryProfiles(home)).toEqual([]);
  });
});

describe("readHistoryVisits", () => {
  const aside = (): HistoryProfile => ({ browser: "aside", format: "chromium", profile: "Default", file: asideFile() });
  const safari = (): HistoryProfile => ({ browser: "safari", format: "safari", profile: "default", file: safariFile() });

  test("maps Chromium visits to rows and keeps only this Mac's visits after the cursor", () => {
    writeChromiumHistory(asideFile(), [
      { id: 1, url: "https://example.com/old", at: "2026-12-02T20:00:00.000Z" },
      { id: 2, url: "https://www.google.com/search?q=wal+mode", title: "wal mode - Google Search",
        at: "2026-12-03T05:30:00.250Z", transition: 0x08000001, durationUs: 4_200_000 },
      { id: 3, url: "https://example.com/from-phone", at: "2026-12-03T06:00:00.000Z", otherDevice: true },
    ]);

    const batch = readHistoryVisits(aside(), 1, temp);

    expect(batch.lastVisitId).toBe(3);
    expect(batch.visits).toEqual([{
      browser: "aside",
      profile: "Default",
      visit_id: 2,
      visited_at: "2026-12-03T05:30:00.250Z",
      day: "2026-12-02",
      url: "https://www.google.com/search?q=wal+mode",
      domain: "www.google.com",
      path: "/search",
      title: "wal mode - Google Search",
      search_query: "wal mode",
      transition_type: "typed",
      visit_duration_ms: 4200,
    }]);
    expect(readHistoryVisits(aside(), 3, temp)).toEqual({ visits: [], lastVisitId: 3 });
  });

  test("reads unrecorded durations as null and unparseable URLs with an empty domain", () => {
    writeChromiumHistory(asideFile(), [{ id: 1, url: "not a url", at: "2026-12-03T18:00:00.000Z" }]);
    const [row] = readHistoryVisits(aside(), 0, temp).visits;
    expect(row).toMatchObject({ url: "not a url", domain: "", path: "", visit_duration_ms: null, transition_type: "link" });
  });

  test("reads Safari rows still in the -wal file of a running browser without changing its files", () => {
    const live = openSafariHistory(safariFile());
    addSafariVisits(live, [
      { id: 1, url: "https://www.youtube.com/results?search_query=focus+music", title: "YouTube", at: "2026-12-03T17:00:00.000Z" },
      { id: 2, url: "https://example.com/synced", at: "2026-12-03T17:01:00.000Z", otherDevice: true },
    ]);
    const before = readFileSync(`${safariFile()}-wal`);

    const batch = readHistoryVisits(safari(), 0, temp);

    expect(batch.lastVisitId).toBe(2);
    expect(batch.visits).toEqual([expect.objectContaining({
      browser: "safari",
      profile: "default",
      visit_id: 1,
      visited_at: "2026-12-03T17:00:00.000Z",
      day: "2026-12-03",
      domain: "www.youtube.com",
      search_query: "focus music",
      transition_type: null,
      visit_duration_ms: null,
    })]);
    expect(readFileSync(`${safariFile()}-wal`).equals(before)).toBe(true);
    live.close();
  });

  test("throws on an unreadable database and removes its temp copy either way", () => {
    mkdirSync(path.dirname(asideFile()), { recursive: true });
    writeFileSync(asideFile(), "this is not sqlite");
    expect(() => readHistoryVisits(aside(), 0, temp)).toThrow();
    expect(() => readHistoryVisits({ ...aside(), file: path.join(home, "missing/History") }, 0, temp)).toThrow();

    writeChromiumHistory(path.join(home, "ok/History"), [{ id: 1, url: "https://example.com/", at: "2026-12-03T18:00:00.000Z" }]);
    expect(readHistoryVisits({ ...aside(), file: path.join(home, "ok/History") }, 0, temp).visits).toHaveLength(1);
    expect(readdirSync(temp)).toEqual([]);
  });
});
