import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ActivitySample } from "@/lib/activity-spool";
import { appTimeZone, localDayKey } from "@/lib/time";
import { YOUTUBE_KINDS } from "@/lib/youtube";

// The local activity warehouse. agent/activity/ingest.ts is its only writer,
// except case_labels and youtube_videos.owner_kind, which the case review CLI
// fills by hand.

/** 2 added youtube_videos. Every table is created if missing, so opening upgrades an older file in place. */
export const ACTIVITY_SCHEMA_VERSION = 2;

export const BROWSER_NAMES = ["aside", "ardia", "chrome", "safari"] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];

/** Root of the collector's files: `$TALLY_ACTIVITY_DIR`, or `~/Library/Application Support/Tally`. */
export function activityDir(): string {
  return process.env.TALLY_ACTIVITY_DIR || path.join(homedir(), "Library", "Application Support", "Tally");
}

export function activityPaths(dir = activityDir()): { db: string; spool: string } {
  return { db: path.join(dir, "activity.db"), spool: path.join(dir, "activity-spool") };
}

const ACTIVITY_DDL = `
CREATE TABLE IF NOT EXISTS ingest_cursors (
  source TEXT PRIMARY KEY,
  cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS window_samples (
  ts TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  app_bundle_id TEXT,
  app_name TEXT,
  window_title TEXT,
  focused_role TEXT,
  browser_url TEXT,
  key_idle_sec REAL NOT NULL,
  mouse_idle_sec REAL NOT NULL,
  scroll_idle_sec REAL NOT NULL,
  audio_playing INTEGER NOT NULL,
  keys_count INTEGER,
  backspaces_count INTEGER,
  clicks_count INTEGER,
  scrolls_count INTEGER,
  redacted INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS window_samples_day ON window_samples (day, ts);
CREATE TABLE IF NOT EXISTS browser_visits (
  browser TEXT NOT NULL,
  profile TEXT NOT NULL,
  visit_id INTEGER NOT NULL,
  visited_at TEXT NOT NULL,
  day TEXT NOT NULL,
  url TEXT NOT NULL,
  domain TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT,
  search_query TEXT,
  transition_type TEXT,
  visit_duration_ms INTEGER,
  PRIMARY KEY (browser, profile, visit_id)
);
CREATE INDEX IF NOT EXISTS browser_visits_day ON browser_visits (day, visited_at);
CREATE TABLE IF NOT EXISTS git_pulses (
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  dirty_files INTEGER NOT NULL,
  insertions INTEGER NOT NULL,
  deletions INTEGER NOT NULL,
  status_hash TEXT NOT NULL,
  PRIMARY KEY (ts, repo_name)
);
CREATE INDEX IF NOT EXISTS git_pulses_repo ON git_pulses (repo_name, ts);
CREATE INDEX IF NOT EXISTS git_pulses_day ON git_pulses (day, ts);
CREATE TABLE IF NOT EXISTS case_labels (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  start_minute INTEGER NOT NULL,
  end_minute INTEGER NOT NULL,
  label TEXT NOT NULL,
  bottleneck_match INTEGER,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS youtube_videos (
  video_id TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL,
  on_music INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  channel TEXT,
  fetched_at TEXT,
  fetch_tries INTEGER NOT NULL DEFAULT 0,
  model_kind TEXT,
  model TEXT,
  tagged_at TEXT,
  owner_kind TEXT,
  corrected_at TEXT
);
CREATE INDEX IF NOT EXISTS youtube_videos_seen ON youtube_videos (seen_at);
`;

/**
 * Opens (creating if needed) the warehouse in WAL mode with the schema applied.
 * Named parameters bind without a `$` prefix (`strict: true`).
 */
export function openActivityDb(file: string): Database {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (version > ACTIVITY_SCHEMA_VERSION) {
    db.close();
    throw new Error(`${file} has schema version ${version}, newer than ${ACTIVITY_SCHEMA_VERSION}`);
  }
  if (version < ACTIVITY_SCHEMA_VERSION) {
    db.transaction(() => {
      db.exec(ACTIVITY_DDL);
      db.exec(`PRAGMA user_version = ${ACTIVITY_SCHEMA_VERSION}`);
    })();
  }
  return db;
}

const dayKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoMs = z.string().datetime({ precision: 3 });
const flag = z.union([z.literal(0), z.literal(1)]);
const count = z.number().int().nonnegative();

export const ingestCursorRowSchema = z.object({
  source: z.string().min(1),
  cursor: z.string(),
  updated_at: isoMs,
}).strict();
export type IngestCursorRow = z.infer<typeof ingestCursorRowSchema>;

export const windowSampleRowSchema = z.object({
  ts: isoMs,
  day: dayKey,
  app_bundle_id: z.string().nullable(),
  app_name: z.string().nullable(),
  window_title: z.string().nullable(),
  focused_role: z.string().nullable(),
  browser_url: z.string().nullable(),
  key_idle_sec: z.number().nonnegative(),
  mouse_idle_sec: z.number().nonnegative(),
  scroll_idle_sec: z.number().nonnegative(),
  audio_playing: flag,
  keys_count: count.nullable(),
  backspaces_count: count.nullable(),
  clicks_count: count.nullable(),
  scrolls_count: count.nullable(),
  redacted: flag,
}).strict();
export type WindowSampleRow = z.infer<typeof windowSampleRowSchema>;

export const browserVisitRowSchema = z.object({
  browser: z.enum(BROWSER_NAMES),
  profile: z.string().min(1),
  visit_id: z.number().int().positive(),
  visited_at: isoMs,
  day: dayKey,
  url: z.string(),
  domain: z.string(),
  path: z.string(),
  title: z.string().nullable(),
  search_query: z.string().nullable(),
  transition_type: z.string().nullable(),
  visit_duration_ms: count.nullable(),
}).strict();
export type BrowserVisitRow = z.infer<typeof browserVisitRowSchema>;

export const gitPulseRowSchema = z.object({
  ts: isoMs,
  day: dayKey,
  repo_name: z.string().min(1),
  branch: z.string().min(1),
  head_sha: z.string().min(1),
  dirty_files: count,
  insertions: count,
  deletions: count,
  status_hash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type GitPulseRow = z.infer<typeof gitPulseRowSchema>;

const minuteOfDay = z.number().int().min(0).max(1440);
export const caseLabelRowSchema = z.object({
  id: z.string().min(1),
  day: dayKey,
  start_minute: minuteOfDay,
  end_minute: minuteOfDay,
  label: z.string().min(1),
  bottleneck_match: flag.nullable(),
  note: z.string(),
  created_at: isoMs,
}).strict().refine((row) => row.end_minute > row.start_minute, "A case ends after it starts");
export type CaseLabelRow = z.infer<typeof caseLabelRowSchema>;

/**
 * One YouTube video seen in a visit or a sample. `title` is oEmbed's, else the
 * browser's page title. The model's tag and the owner's correction are kept
 * apart, so a correction is never overwritten and `eval` can score the model.
 */
export const youtubeVideoRowSchema = z.object({
  video_id: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  /** The latest visit or sample that showed it. */
  seen_at: isoMs,
  /** Seen on music.youtube.com, which makes it music without asking a model. */
  on_music: flag,
  title: z.string().nullable(),
  channel: z.string().nullable(),
  /** When oEmbed answered. Null until then. */
  fetched_at: isoMs.nullable(),
  fetch_tries: count,
  model_kind: z.enum(YOUTUBE_KINDS).nullable(),
  model: z.string().nullable(),
  tagged_at: isoMs.nullable(),
  owner_kind: z.enum(YOUTUBE_KINDS).nullable(),
  corrected_at: isoMs.nullable(),
}).strict();
export type YoutubeVideoRow = z.infer<typeof youtubeVideoRowSchema>;

const bit = (value: boolean): 0 | 1 => (value ? 1 : 0);

// localDayKey builds a formatter per call (about 23 µs), which dominated a
// first backfill of 250,000 visits. Every time zone offset is a multiple of 15
// minutes, so the local day cannot change inside a UTC-aligned 15-minute bucket.
const QUARTER_HOUR_MS = 15 * 60_000;
const dayByBucket = new Map<string, string>();

/** The local day key (`appTimeZone()`) for an instant, memoized per 15-minute bucket. */
export function activityDay(date: Date): string {
  const timeZone = appTimeZone();
  const key = `${timeZone}/${Math.floor(date.getTime() / QUARTER_HOUR_MS)}`;
  let day = dayByBucket.get(key);
  if (!day) {
    day = localDayKey(date, timeZone);
    dayByBucket.set(key, day);
  }
  return day;
}

export function windowSampleRow(sample: ActivitySample): WindowSampleRow {
  return {
    ts: sample.ts,
    day: activityDay(new Date(sample.ts)),
    app_bundle_id: sample.appBundleId,
    app_name: sample.appName,
    window_title: sample.windowTitle,
    focused_role: sample.focusedRole,
    browser_url: sample.browserUrl,
    key_idle_sec: sample.keyIdleSec,
    mouse_idle_sec: sample.mouseIdleSec,
    scroll_idle_sec: sample.scrollIdleSec,
    audio_playing: bit(sample.audioPlaying),
    keys_count: sample.keysCount,
    backspaces_count: sample.backspacesCount,
    clicks_count: sample.clicksCount,
    scrolls_count: sample.scrollsCount,
    redacted: bit(sample.redacted),
  };
}
