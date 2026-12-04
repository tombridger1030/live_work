import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runIngest, syncNoteLabels, type IngestOptions } from "@/agent/activity/ingest";
import type { DayNote } from "@/lib/plan";
import { openActivityDb, windowSampleRowSchema, youtubeVideoRowSchema, type YoutubeVideoRow } from "@/lib/activity-schema";
import { videoKind } from "@/lib/youtube";
import type { ActivitySample } from "@/lib/activity-spool";
import { addChromiumVisits, openChromiumHistory } from "./activity-history-fixtures";

let root: string;
let options: IngestOptions;

const sample = (ts: string, changes: Partial<ActivitySample> = {}): ActivitySample => ({
  schemaVersion: 1,
  ts,
  appBundleId: "com.apple.Terminal",
  appName: "Terminal",
  windowTitle: "zsh",
  focusedRole: "AXTextArea",
  browserUrl: null,
  keyIdleSec: 0.4,
  mouseIdleSec: 3,
  scrollIdleSec: 60,
  audioPlaying: false,
  keysCount: 12,
  backspacesCount: 1,
  clicksCount: 0,
  scrollsCount: 0,
  redacted: false,
  ...changes,
});
const line = (value: ActivitySample) => `${JSON.stringify(value)}\n`;

const db = () => new Database(options.dbPath, { readonly: true });
const count = (table: string) => {
  const handle = db();
  try {
    return (handle.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    handle.close();
  }
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "activity-ingest-"));
  mkdirSync(path.join(root, "spool"));
  mkdirSync(path.join(root, "home"));
  mkdirSync(path.join(root, "temp"));
  mkdirSync(path.join(root, "repos"));
  options = {
    dbPath: path.join(root, "activity.db"),
    spoolDir: path.join(root, "spool"),
    home: path.join(root, "home"),
    gitRoots: [path.join(root, "repos")],
    tempParent: path.join(root, "temp"),
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("spool ingest", () => {
  test("ingests whole lines once and leaves a cut-off last line for the next run", async () => {
    const file = path.join(options.spoolDir, "2026-12-03.jsonl");
    const third = line(sample("2026-12-03T17:00:04.000Z", { audioPlaying: true }));
    writeFileSync(file, line(sample("2026-12-03T17:00:00.000Z")) + line(sample("2026-12-03T17:00:02.000Z")) + third.slice(0, 40));

    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 2, rejected: 0 });
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 0, rejected: 0 });

    appendFileSync(file, third.slice(40) + line(sample("2026-12-03T17:00:06.000Z", { keysCount: null, backspacesCount: null, clicksCount: null, scrollsCount: null })));
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 2, rejected: 0 });
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 0, rejected: 0 });

    const handle = db();
    const rows = handle.query("SELECT * FROM window_samples ORDER BY ts").all().map((row) => windowSampleRowSchema.parse(row));
    handle.close();
    expect(rows.map((row) => [row.ts, row.day, row.audio_playing, row.keys_count])).toEqual([
      ["2026-12-03T17:00:00.000Z", "2026-12-03", 0, 12],
      ["2026-12-03T17:00:02.000Z", "2026-12-03", 0, 12],
      ["2026-12-03T17:00:04.000Z", "2026-12-03", 1, 12],
      ["2026-12-03T17:00:06.000Z", "2026-12-03", 0, null],
    ]);
  });

  test("counts off-contract lines as rejected and keeps ingesting the rest", async () => {
    writeFileSync(path.join(options.spoolDir, "2026-12-03.jsonl"), [
      line(sample("2026-12-03T17:00:00.000Z")),
      "{not json\n",
      `${JSON.stringify({ ...sample("2026-12-03T17:00:02.000Z"), typedText: "secret" })}\n`,
      line(sample("2026-12-03T17:00:04.000Z")),
    ].join(""));
    writeFileSync(path.join(options.spoolDir, "notes.txt"), "not a spool file\n");

    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 2, rejected: 2 });
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 0, rejected: 0 });
  });

  test("re-reads a replaced, shorter spool file without duplicating rows", async () => {
    const file = path.join(options.spoolDir, "2026-12-03.jsonl");
    writeFileSync(file, line(sample("2026-12-03T17:00:00.000Z")) + line(sample("2026-12-03T17:00:02.000Z")));
    await runIngest(options);
    writeFileSync(file, line(sample("2026-12-03T17:00:02.000Z")));
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 0, rejected: 0 });
    expect(count("window_samples")).toBe(2);
  });
});

describe("browser ingest", () => {
  test("inserts new visits once per run and skips a broken profile without failing the run", async () => {
    const aside = openChromiumHistory(path.join(options.home, "Library/Application Support/Aside/Default/History"));
    addChromiumVisits(aside, [{ id: 1, url: "https://example.com/a", at: "2026-12-03T17:00:00.000Z" }]);
    const chrome = path.join(options.home, "Library/Application Support/Google/Chrome/Default/History");
    mkdirSync(path.dirname(chrome), { recursive: true });
    writeFileSync(chrome, "corrupt");

    const first = await runIngest(options);
    expect(first.browserVisits).toEqual({ "aside/Default": 1 });
    expect(first.skipped).toEqual([expect.stringMatching(/^browser\/chrome\/Default: /)]);

    expect((await runIngest(options)).browserVisits).toEqual({ "aside/Default": 0 });
    addChromiumVisits(aside, [{ id: 2, url: "https://example.com/b", at: "2026-12-03T17:05:00.000Z" }]);
    aside.close();
    expect((await runIngest(options)).browserVisits).toEqual({ "aside/Default": 1 });
    expect(count("browser_visits")).toBe(2);
    expect(readdirSync(options.tempParent!)).toEqual([]);
  });

  test("removes history copies a crashed run left behind", async () => {
    const stale = path.join(options.tempParent!, "tally-history-crashed");
    mkdirSync(stale);
    writeFileSync(path.join(stale, "History"), "copy");
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(stale, old, old);
    const fresh = path.join(options.tempParent!, "tally-history-running");
    mkdirSync(fresh);

    await runIngest(options);
    expect(readdirSync(options.tempParent!)).toEqual(["tally-history-running"]);
  });
});

describe("git pulses", () => {
  const repo = () => path.join(options.gitRoots[0], "demo");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo(), "-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const pulses = () => {
    const handle = db();
    try {
      return handle.query("SELECT repo_name, branch, dirty_files, insertions, deletions FROM git_pulses ORDER BY ts").all();
    } finally {
      handle.close();
    }
  };
  let minute = 0;
  const run = () => runIngest({ ...options, now: new Date(Date.UTC(2026, 11, 3, 17, minute++)) });
  const touch = (file: string, text: string, seconds: number) => {
    writeFileSync(file, text);
    utimesSync(file, seconds, seconds);
  };

  test("records a pulse only when the branch, head, status, or a dirty file changes", async () => {
    mkdirSync(repo());
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo(), "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    mkdirSync(path.join(options.gitRoots[0], "not-a-repo"));

    expect((await run()).gitPulses).toBe(1);
    expect((await run()).gitPulses).toBe(0);

    touch(path.join(repo(), "a.txt"), "one\ntwo\n", 1_800_000_000);
    expect((await run()).gitPulses).toBe(1);
    expect((await run()).gitPulses).toBe(0);

    touch(path.join(repo(), "a.txt"), "one\ntwo\nthree\n", 1_800_000_060);
    expect((await run()).gitPulses).toBe(1);

    git("checkout", "-q", "-b", "feature");
    expect((await run()).gitPulses).toBe(1);
    expect((await run()).gitPulses).toBe(0);

    expect(pulses()).toEqual([
      { repo_name: "demo", branch: "main", dirty_files: 0, insertions: 0, deletions: 0 },
      { repo_name: "demo", branch: "main", dirty_files: 1, insertions: 1, deletions: 0 },
      { repo_name: "demo", branch: "main", dirty_files: 1, insertions: 2, deletions: 0 },
      { repo_name: "demo", branch: "feature", dirty_files: 1, insertions: 2, deletions: 0 },
    ]);
  });
});

describe("schema upgrade", () => {
  test("a version 1 database gains youtube_videos at version 2 and keeps every row", async () => {
    writeFileSync(path.join(options.spoolDir, "2026-12-03.jsonl"), line(sample("2026-12-03T17:00:00.000Z")));
    await runIngest(options);
    const v1 = new Database(options.dbPath);
    v1.exec("DROP TABLE youtube_videos; PRAGMA user_version = 1;");
    v1.close();

    const upgraded = openActivityDb(options.dbPath);
    const version = (upgraded.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const tables = (upgraded.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    upgraded.close();
    expect(version).toBe(2);
    expect(tables).toContain("youtube_videos");
    expect(count("window_samples")).toBe(1);
    expect((await runIngest(options)).windowSamples).toEqual({ inserted: 0, rejected: 0 });
  });

  test("a database from a newer version is refused, not rewritten", () => {
    const newer = new Database(options.dbPath, { create: true });
    newer.exec("PRAGMA user_version = 3;");
    newer.close();
    expect(() => openActivityDb(options.dbPath)).toThrow(/newer than 2/);
  });
});

describe("YouTube videos", () => {
  const SONG = "dQw4w9WgXcQ";
  const TALK = "M7lc1UVf-VE";
  const MUSIC = "aqz-KE-bpKQ";
  const GONE = "9bZkp7q19f0";
  const IN_FRONT = "kJQP7kiw5Fk";
  const now = new Date("2026-12-03T18:00:00.000Z");
  const oembedUrl = (id: string) => `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`;

  type Fakes = { requests: string[]; prompts: string[]; online: boolean; model: boolean };
  let fakes: Fakes;
  const run = () => runIngest({
    ...options,
    now,
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      fakes.requests.push(url);
      if (!fakes.online) throw new TypeError("fetch failed");
      const id = new URL(new URL(url).searchParams.get("url") ?? "").searchParams.get("v");
      if (id === GONE) return new Response("Unauthorized", { status: 401 });
      return Response.json({ title: `Title of ${id}`, author_name: `Channel of ${id}`, html: "<iframe>" });
    }) as typeof fetch,
    connectModel: async () => (fakes.model
      ? {
        model: "fake:1b",
        chat: async ({ user }) => {
          fakes.prompts.push(user);
          return JSON.stringify({ kind: user.includes(TALK) ? "learning" : user.includes("Removed") ? "nonsense" : "music" });
        },
      }
      : null),
  });
  const videos = () => {
    const handle = db();
    try {
      return Object.fromEntries((handle.query("SELECT * FROM youtube_videos ORDER BY video_id").all() as YoutubeVideoRow[])
        .map((row) => [row.video_id, youtubeVideoRowSchema.parse(row)]));
    } finally {
      handle.close();
    }
  };

  beforeEach(() => {
    fakes = { requests: [], prompts: [], online: true, model: true };
    const aside = openChromiumHistory(path.join(options.home, "Library/Application Support/Aside/Default/History"));
    addChromiumVisits(aside, [
      { id: 1, url: `https://www.youtube.com/watch?v=${SONG}&list=RD`, title: "(2) Song - YouTube", at: "2026-12-03T17:00:00.000Z" },
      { id: 2, url: `https://youtu.be/${TALK}`, title: null, at: "2026-12-03T17:01:00.000Z" },
      { id: 3, url: `https://music.youtube.com/watch?v=${MUSIC}`, title: "Album - YouTube Music", at: "2026-12-03T17:02:00.000Z" },
      { id: 4, url: `https://www.youtube.com/watch?v=${GONE}`, title: "Removed - YouTube", at: "2026-12-03T17:03:00.000Z" },
      { id: 5, url: "https://www.youtube.com/results?search_query=private+search", title: "private search - YouTube", at: "2026-12-03T17:04:00.000Z" },
      { id: 6, url: "https://example.com/a", title: "Example", at: "2026-12-03T17:05:00.000Z" },
    ]);
    aside.close();
    writeFileSync(path.join(options.spoolDir, "2026-12-03.jsonl"), line(sample("2026-12-03T17:06:00.000Z", {
      appBundleId: "at.studio.AsideBrowser", appName: "Aside", browserUrl: `https://www.youtube.com/shorts/${IN_FRONT}`,
    })));
  });

  test("each new video gets oEmbed's channel from its watch URL alone, and the local model's kind once", async () => {
    const first = await run();
    expect(first.youtube).toMatchObject({
      newVideos: 5,
      oembed: { fetched: 4, failed: 1 },
      tags: { tagged: 3, failed: 0, model: "fake:1b" },
    });
    expect(fakes.requests.sort()).toEqual([SONG, TALK, MUSIC, GONE, IN_FRONT].map(oembedUrl).sort());
    const rows = videos();
    expect(rows[SONG]).toMatchObject({ title: `Title of ${SONG}`, channel: `Channel of ${SONG}`, model_kind: "music", model: "fake:1b", fetch_tries: 1 });
    expect(rows[TALK]).toMatchObject({ model_kind: "learning" });
    expect(rows[MUSIC]).toMatchObject({ on_music: 1, model_kind: null });
    expect(videoKind(rows[MUSIC])).toEqual({ kind: "music", source: "url" });
    expect(rows[GONE]).toMatchObject({ title: "Removed", channel: null, fetched_at: null, fetch_tries: 1, model_kind: null });
    expect(fakes.prompts).toContain(`Title: Title of ${TALK}\nChannel: Channel of ${TALK}`);

    // A second run asks for nothing it already has; only the refused video is retried.
    fakes.requests = [];
    fakes.prompts = [];
    const second = await run();
    expect(second.youtube).toMatchObject({ newVideos: 0, oembed: { fetched: 0, failed: 1 }, tags: { tagged: 0 } });
    expect(fakes.requests).toEqual([oembedUrl(GONE)]);
    expect(fakes.prompts).toEqual([]);
  });

  test("a video oEmbed keeps refusing is tagged from its page title; the owner's kind is never replaced", async () => {
    await run();
    const writer = openActivityDb(options.dbPath);
    writer.query("UPDATE youtube_videos SET owner_kind = 'other' WHERE video_id IN (?, ?)").run(GONE, SONG);
    writer.close();
    await run();
    fakes.prompts = [];
    const third = await run();
    expect(fakes.prompts).toEqual(["Title: Removed\nChannel: unknown"]);
    expect(third.youtube.tags).toMatchObject({ tagged: 0, failed: 1 });
    const rows = videos();
    expect(rows[SONG]).toMatchObject({ owner_kind: "other", model_kind: "music" });
    expect(videoKind(rows[SONG])).toEqual({ kind: "other", source: "owner" });
    expect(rows[GONE]).toMatchObject({ owner_kind: "other", model_kind: null, fetch_tries: 3 });
  });

  test("YouTube unreachable or no local model leaves videos for a later run and the ingest finishes", async () => {
    fakes.online = false;
    fakes.model = false;
    const offline = await run();
    expect(offline.windowSamples.inserted).toBe(1);
    expect(offline.youtube.oembed).toMatchObject({ fetched: 0, failed: 0, skipped: expect.stringMatching(/^oEmbed unreachable/) });
    expect(fakes.requests.length).toBeLessThanOrEqual(5);
    expect(Object.values(videos()).every((row) => row.fetch_tries === 0)).toBe(true);

    fakes.online = true;
    const noModel = await run();
    expect(noModel.youtube.oembed.fetched).toBe(4);
    expect(noModel.youtube.tags).toMatchObject({ tagged: 0, skipped: "no local model" });

    fakes.model = true;
    expect((await run()).youtube.tags.tagged).toBe(3);
  });

  test("a run fetches at most 30 videos, newest first", async () => {
    const chrome = openChromiumHistory(path.join(options.home, "Library/Application Support/Google/Chrome/Default/History"));
    addChromiumVisits(chrome, Array.from({ length: 40 }, (_, index) => ({
      id: index + 1,
      url: `https://www.youtube.com/watch?v=bulk${String(index).padStart(7, "0")}`,
      at: new Date(Date.parse("2026-12-03T16:00:00.000Z") + index * 60_000).toISOString(),
    })));
    chrome.close();
    fakes.model = false;
    const first = await run();
    expect(first.youtube.newVideos).toBe(45);
    expect(first.youtube.oembed.fetched + first.youtube.oembed.failed).toBe(30);
    expect(fakes.requests).toContain(oembedUrl("bulk0000039"));
    expect(fakes.requests).not.toContain(oembedUrl("bulk0000000"));
  });
});

describe("day note labels", () => {
  // 2026-11-04 20:00Z is 13:00 that day in the app's zone.
  const now = new Date("2026-11-04T20:00:00.000Z");
  const note = (over: Partial<DayNote> = {}): DayNote => ({
    id: "n1", day: "2026-11-04", startMinute: 580, endMinute: 630, text: "drifted on X", tag: "drift",
    createdAt: "2026-11-04T17:00:00.000Z", updatedAt: "2026-11-04T17:00:00.000Z", ...over,
  });
  let served: { status: number; notes: unknown[] };
  let requests: string[];
  const sync = (online = true) => syncNoteLabels({
    dbPath: options.dbPath,
    baseUrl: "https://tally.test/",
    token: "app-token",
    now,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
      if (!online) throw new TypeError("fetch failed");
      return Response.json({ notes: served.notes }, { status: served.status });
    }) as typeof fetch,
  });
  const labels = () => {
    const handle = db();
    try {
      return handle.query("SELECT id, day, start_minute, end_minute, label, note FROM case_labels ORDER BY id").all() as Record<string, unknown>[];
    } finally {
      handle.close();
    }
  };
  const cliLabel = { id: "2026-11-04/09:40-10:30", day: "2026-11-04", start_minute: 580, end_minute: 630, label: "research", bottleneck_match: null, note: "mine", created_at: "2026-11-04T18:00:00.000Z" };
  const insertLabel = (row: typeof cliLabel) => {
    const handle = openActivityDb(options.dbPath);
    handle.query("INSERT INTO case_labels VALUES ($id, $day, $start_minute, $end_minute, $label, $bottleneck_match, $note, $created_at)").run(row);
    handle.close();
  };

  beforeEach(() => {
    served = { status: 200, notes: [] };
    requests = [];
    insertLabel(cliLabel);
  });

  test("each tagged note becomes one label, fetched with the app token, and a second run changes nothing", async () => {
    served.notes = [note(), note({ id: "n2", tag: "paper", text: "" }), note({ id: "plain", tag: undefined })];
    expect(await sync()).toEqual({ since: "2026-10-22", notes: 2, upserted: 2, removed: 0 });
    expect(requests).toEqual(["https://tally.test/api/plan?notesSince=2026-10-22 Bearer app-token"]);
    expect(labels()).toEqual([
      { id: cliLabel.id, day: "2026-11-04", start_minute: 580, end_minute: 630, label: "research", note: "mine" },
      { id: "note:n1", day: "2026-11-04", start_minute: 580, end_minute: 630, label: "drift", note: "drifted on X" },
      { id: "note:n2", day: "2026-11-04", start_minute: 580, end_minute: 630, label: "paper_writing", note: "" },
    ]);
    expect(await sync()).toEqual({ since: "2026-10-22", notes: 2, upserted: 0, removed: 0 });
  });

  test("an edit updates its label, and a deleted or untagged note loses it; the CLI's label stays", async () => {
    served.notes = [note(), note({ id: "n2", tag: "phone" })];
    await sync();
    served.notes = [note({ startMinute: 560, tag: "work", updatedAt: "2026-11-04T19:00:00.000Z" }), note({ id: "n2", tag: undefined })];
    expect(await sync()).toMatchObject({ upserted: 1, removed: 1 });
    expect(labels()).toEqual([
      expect.objectContaining({ id: cliLabel.id, label: "research" }),
      expect.objectContaining({ id: "note:n1", start_minute: 560, label: "other_work" }),
    ]);
  });

  test("offline, a server error or a bad reply changes nothing", async () => {
    served.notes = [note()];
    await sync();
    served.notes = [];
    expect(await sync(false)).toEqual({ failed: "fetch failed" });
    served.status = 503;
    expect(await sync()).toEqual({ failed: "HTTP 503" });
    served = { status: 200, notes: [{ ...note(), startMinute: 700 }] };
    expect(await sync()).toEqual({ failed: "note end is invalid" });
    expect(labels()).toHaveLength(2);
  });

  test("labels from before the window are left alone", async () => {
    insertLabel({ ...cliLabel, id: "note:old", day: "2026-10-10" });
    served.notes = [note({ id: "old", day: "2026-10-10", text: "edited" })];
    expect(await sync()).toMatchObject({ notes: 0, removed: 0 });
    expect(labels().find((row) => row.id === "note:old")).toMatchObject({ note: "mine" });
  });

  test("with no server configured it does nothing", async () => {
    expect(await syncNoteLabels({ dbPath: options.dbPath, baseUrl: null, token: "t" })).toEqual({ skipped: "TALLY_BASE_URL is not set" });
  });
});
