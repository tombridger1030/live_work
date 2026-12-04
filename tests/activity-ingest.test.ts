import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runIngest, type IngestOptions } from "@/agent/activity/ingest";
import { windowSampleRowSchema } from "@/lib/activity-schema";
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
