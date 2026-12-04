import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { runIngest, syncDigests } from "@/agent/activity/ingest";
import { GET, PUT } from "@/app/api/plan/activity/route";
import { buildActivityDigest, parseActivityDigest, type DayActivityDigest } from "@/lib/activity-digest";
import { createOwnerSessionToken, OWNER_SESSION_COOKIE } from "@/lib/auth";
import { middleware } from "@/middleware";
import { localDayKey, shiftDay } from "@/lib/time";

// The digest is private: only the Mac writes it, and only the owner or the Mac reads it.
const SECRET = "activity-route-test-secret";
const APP_TOKEN = "activity-route-test-app-token";
const today = localDayKey(new Date());
const dataDir = path.join(tmpdir(), `activity-route-${crypto.randomUUID()}`);
const bearer = (token = APP_TOKEN) => ({ authorization: `Bearer ${token}` });
const ownerCookie = () => ({ cookie: `${OWNER_SESSION_COOKIE}=${createOwnerSessionToken(SECRET)}` });

const digestFor = (day: string): DayActivityDigest => buildActivityDigest({
  day,
  generatedAt: new Date().toISOString(),
  timeZone: "Etc/GMT+7",
  samples: [],
  visits: [{ browser: "aside", visited_at: `${day}T18:00:00.000Z`, domain: "github.com", path: "/a/b", search_query: null }],
  pulses: [],
  reposSeenBefore: new Set(),
  presence: null,
  youtubeVisits: [],
  videoKinds: new Map(),
});
const put = (body: unknown, headers: Record<string, string>) =>
  PUT(new Request("https://example.test/api/plan/activity", { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
const get = (day: string, headers: Record<string, string> = {}) =>
  GET(new Request(`https://example.test/api/plan/activity?day=${day}`, { headers }));

beforeAll(() => {
  process.env.OWNER_SECRET = SECRET;
  process.env.TALLY_APP_TOKEN = APP_TOKEN;
  process.env.WORK_LIVE_DATA_DIR = dataDir;
});
afterAll(() => {
  delete process.env.OWNER_SECRET;
  delete process.env.TALLY_APP_TOKEN;
  delete process.env.WORK_LIVE_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("who can touch a digest", () => {
  test("the owner's browser session can't write one, nor can the owner secret as a token", async () => {
    expect((await put(digestFor(today), { ...ownerCookie(), origin: "https://example.test" })).status).toBe(401);
    expect((await put(digestFor(today), bearer(SECRET))).status).toBe(401);
    expect((await get(today, bearer())).status).toBe(404);
  });

  test("nobody without a session or the token reads one", async () => {
    expect((await put(digestFor(today), bearer())).status).toBe(200);
    const response = await get(today);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("github.com");
  });

  test("the Mac writes with its token, and both the Mac and the owner read it back", async () => {
    const digest = digestFor(shiftDay(today, -1));
    expect((await put(digest, bearer())).status).toBe(200);
    for (const headers of [bearer(), ownerCookie()]) {
      const response = await get(digest.day, headers);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { digest: DayActivityDigest }).digest).toEqual(digest);
    }
  });

  test("a raw URL, a day not yet begun, a bad day or an oversized body is refused", async () => {
    const leaky = { ...digestFor(today), foregroundByApp: [{ app: "https://example.com/private?q=1", minutes: 1, activeInputMinutes: 1 }] };
    expect((await put(leaky, bearer())).status).toBe(400);
    expect((await put(digestFor(shiftDay(today, 3)), bearer())).status).toBe(400);
    expect((await get("2026-13-40", bearer())).status).toBe(400);
    expect((await put({ ...digestFor(today), pad: "x".repeat(20_000) }, bearer())).status).toBe(413);
  });

  test("the deployed site lets the Mac's sync reach the route", () => {
    process.env.VERCEL = "1";
    try {
      expect(middleware(new NextRequest("https://example.test/api/plan/activity", { method: "PUT" })).status).not.toBe(503);
    } finally {
      delete process.env.VERCEL;
    }
  });
});

describe("the Mac's sync", () => {
  let root: string;
  let dbPath: string;
  // Noon in the app's zone, so the ten minutes of samples never cross midnight.
  const now = new Date("2026-12-02T19:00:00.000Z");
  const day = localDayKey(now);
  const spoolLine = (ts: string, idle: number) => `${JSON.stringify({
    schemaVersion: 1, ts, appBundleId: "com.apple.Terminal", appName: "Terminal", windowTitle: "private title", focusedRole: null,
    browserUrl: null, keyIdleSec: idle, mouseIdleSec: idle, scrollIdleSec: idle, audioPlaying: false,
    keysCount: null, backspacesCount: null, clicksCount: null, scrollsCount: null, redacted: false,
  })}\n`;

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "activity-sync-"));
    for (const dir of ["spool", "home", "temp", "repos"]) mkdirSync(path.join(root, dir));
    dbPath = path.join(root, "activity.db");
    // Ten minutes ending now: typing, then hands off the Mac for eight minutes.
    let lines = "";
    for (let back = 600; back > 0; back -= 2) lines += spoolLine(new Date(now.getTime() - back * 1000).toISOString(), back > 480 ? 0.5 : 600 - back - 120 + 0.5);
    writeFileSync(path.join(root, "spool", `${day}.jsonl`), lines);
    await runIngest({ dbPath, spoolDir: path.join(root, "spool"), home: path.join(root, "home"), gitRoots: [path.join(root, "repos")], tempParent: path.join(root, "temp"), now });
  });

  /** Routes the digest PUT to the real handler; presence answers with the owner at the desk all day. */
  const tally = (calls: string[]): typeof fetch => (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}${new URL(url).search}`);
    if (url.includes("presence=")) {
      return Response.json({ frames: Array.from({ length: 288 }, (_, index) => ({ minute: index * 5, present: true })) });
    }
    return PUT(new Request(url, init));
  }) as typeof fetch;

  test("sends yesterday and day with the webcam fused in, then only day once yesterday has settled", async () => {
    const calls: string[] = [];
    const first = await syncDigests({ dbPath, baseUrl: "https://tally.test/", token: APP_TOKEN, now, fetch: tally(calls) });
    expect(first).toEqual({ days: [
      { day: shiftDay(day, -1), sent: true, presence: true },
      { day: day, sent: true, presence: true },
    ] });
    expect(calls).toContain(`GET /api/plan?presence=${day}`);
    const saved = parseActivityDigest(((await (await get(day, bearer())).json()) as { digest: unknown }).digest);
    expect(saved.foregroundByApp[0].app).toBe("Terminal");
    expect(saved.offMacAtDeskSpans.length).toBe(1);
    expect(JSON.stringify(saved)).not.toContain("private title");

    const second = await syncDigests({ dbPath, baseUrl: "https://tally.test", token: APP_TOKEN, now, fetch: tally([]) });
    expect(second).toEqual({ days: [{ day: day, sent: true, presence: true }] });
  });

  test("an unreachable Tally is reported, never thrown, and retried next run", async () => {
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const result = await syncDigests({ dbPath, baseUrl: "https://tally.test", token: APP_TOKEN, now, fetch: offline });
    expect(result).toEqual({ days: [
      { day: shiftDay(day, -1), sent: false, presence: false, detail: "fetch failed" },
      { day: day, sent: false, presence: false, detail: "fetch failed" },
    ] });
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM ingest_cursors WHERE source LIKE 'digest/%'").get()).toEqual({ n: 0 });
    db.close();
  });

  test("with no origin configured, nothing leaves the Mac", async () => {
    const calls: string[] = [];
    expect(await syncDigests({ dbPath, baseUrl: null, token: APP_TOKEN, now, fetch: tally(calls) })).toEqual({ skipped: "TALLY_BASE_URL is not set" });
    expect(calls).toEqual([]);
  });
});
