import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { discoverHistoryProfiles, HISTORY_TEMP_PREFIX, readHistoryVisits } from "@/lib/activity-browsers";
import { buildActivityDigest, type DayActivityDigest, type DigestPulse, type DigestSample, type DigestVisit } from "@/lib/activity-digest";
import { NOTE_LABEL_PREFIX, noteLabelRow } from "@/lib/activity-cases";
import { activityDay, activityPaths, openActivityDb, windowSampleRow, type CaseLabelRow, type GitPulseRow, type YoutubeVideoRow } from "@/lib/activity-schema";
import { parseSpoolLine } from "@/lib/activity-spool";
import { connectOllama, type Ollama } from "@/lib/ollama";
import { parseDayNote } from "@/lib/plan";
import type { PresenceFrame } from "@/lib/plan-actuals";
import { appTimeZone, shiftDay } from "@/lib/time";
import { videoKind, type AttributionVisit, type YoutubeKind } from "@/lib/youtube";
import { enrichYoutube, type YoutubeSummary } from "./youtube";

// The only writer to activity.db. Each run is one pass: unread spool lines,
// new browser visits, a git pulse for each repo that changed, then the YouTube
// videos in them. Every source commits its rows and its cursor in one
// transaction, so a run can stop anywhere and the next one converges without
// duplicates.

export type IngestOptions = {
  dbPath: string;
  spoolDir: string;
  /** Home folder that holds the browsers' Library folders. */
  home: string;
  /** Folders whose direct children are git repositories. */
  gitRoots: string[];
  tempParent?: string;
  now?: Date;
  /** For YouTube's oEmbed. */
  fetch?: typeof fetch;
  /** The local model that tags each video's kind. */
  connectModel?: () => Promise<Ollama | null>;
};

export type IngestSummary = {
  windowSamples: { inserted: number; rejected: number };
  /** Inserted visits per `browser/profile`. */
  browserVisits: Record<string, number>;
  gitPulses: number;
  youtube: YoutubeSummary;
  /** Sources this run could not read, with the reason. The next run retries them. */
  skipped: string[];
  durationMs: number;
};

const SPOOL_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const NEWLINE = 0x0a;
const STALE_COPY_MS = 10 * 60_000;

function readCursor(db: Database, source: string): string | null {
  const row = db.query("SELECT cursor FROM ingest_cursors WHERE source = ?").get(source) as { cursor: string } | null;
  return row?.cursor ?? null;
}

function writeCursor(db: Database, source: string, cursor: string, now: Date): void {
  db.query(`INSERT INTO ingest_cursors (source, cursor, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`)
    .run(source, cursor, now.toISOString());
}

function readBytes(file: string, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(to - from);
  const fd = openSync(file, "r");
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from));
  } finally {
    closeSync(fd);
  }
}

/** Ingests whole lines after each spool file's byte cursor. A cut-off last line waits for the next run. */
function ingestSpool(db: Database, spoolDir: string, now: Date): IngestSummary["windowSamples"] {
  const totals = { inserted: 0, rejected: 0 };
  if (!existsSync(spoolDir)) return totals;
  const insert = db.query(`INSERT OR IGNORE INTO window_samples VALUES (
    $ts, $day, $app_bundle_id, $app_name, $window_title, $focused_role, $browser_url,
    $key_idle_sec, $mouse_idle_sec, $scroll_idle_sec, $audio_playing,
    $keys_count, $backspaces_count, $clicks_count, $scrolls_count, $redacted)`);
  for (const name of readdirSync(spoolDir).filter((entry) => SPOOL_FILE.test(entry)).sort()) {
    const file = path.join(spoolDir, name);
    const source = `spool/${name}`;
    const size = statSync(file).size;
    const saved = Number(readCursor(db, source) ?? 0);
    // A file shorter than its cursor was replaced; reading it again is safe because ts is the key.
    const offset = saved <= size ? saved : 0;
    if (offset === size) continue;
    const bytes = readBytes(file, offset, size);
    const end = bytes.lastIndexOf(NEWLINE);
    if (end < 0) continue;
    db.transaction(() => {
      for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
        if (!line) continue;
        let row;
        try {
          row = windowSampleRow(parseSpoolLine(line));
        } catch {
          totals.rejected += 1;
          continue;
        }
        totals.inserted += insert.run(row).changes;
      }
      writeCursor(db, source, String(offset + end + 1), now);
    })();
  }
  return totals;
}

function removeStaleCopies(tempParent: string, now: Date): void {
  for (const entry of readdirSync(tempParent)) {
    if (!entry.startsWith(HISTORY_TEMP_PREFIX)) continue;
    const dir = path.join(tempParent, entry);
    if (now.getTime() - statSync(dir).mtimeMs > STALE_COPY_MS) rmSync(dir, { recursive: true, force: true });
  }
}

function ingestBrowsers(db: Database, options: Required<IngestOptions>, skipped: string[]): Record<string, number> {
  removeStaleCopies(options.tempParent, options.now);
  const inserted: Record<string, number> = {};
  const insert = db.query(`INSERT OR IGNORE INTO browser_visits VALUES (
    $browser, $profile, $visit_id, $visited_at, $day, $url, $domain, $path,
    $title, $search_query, $transition_type, $visit_duration_ms)`);
  for (const profile of discoverHistoryProfiles(options.home)) {
    const key = `${profile.browser}/${profile.profile}`;
    const source = `browser/${key}`;
    try {
      const batch = readHistoryVisits(profile, Number(readCursor(db, source) ?? 0), options.tempParent);
      db.transaction(() => {
        inserted[key] = batch.visits.reduce((sum, row) => sum + insert.run(row).changes, 0);
        writeCursor(db, source, String(batch.lastVisitId), options.now);
      })();
    } catch (error) {
      skipped.push(`${source}: ${(error as Error).message}`);
    }
  }
  return inserted;
}

type GitState = Pick<GitPulseRow, "branch" | "head_sha" | "dirty_files" | "status_hash">;

async function git(repo: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const child = Bun.spawn(["git", "--no-optional-locks", "-C", repo, ...args], { stdout: "pipe", stderr: "ignore" });
  const stdout = await new Response(child.stdout).text();
  return { ok: (await child.exited) === 0, stdout };
}

// Space-separated fields before the path in each `git status --porcelain=v2` entry kind.
const FIELDS_BEFORE_PATH: Record<string, number> = { "1": 8, "2": 9, u: 10, "?": 1, "!": 1 };

function entryPath(entry: string): string {
  let start = 0;
  for (let field = 0; field < FIELDS_BEFORE_PATH[entry[0]]; field += 1) start = entry.indexOf(" ", start) + 1;
  return entry.slice(start);
}

/**
 * The status hash covers the branch, every changed path's status line, and
 * that file's modification time, so editing an already-dirty file counts as a
 * change even though its status line stays the same.
 */
function gitStateFromStatus(repo: string, statusZ: string): GitState {
  const fields = statusZ.split("\0").filter(Boolean);
  const header = (key: string) => fields.find((field) => field.startsWith(`# ${key} `))?.slice(key.length + 3);
  const entries: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field.startsWith("#")) continue;
    // A rename entry is followed by its original path as a separate field.
    if (field.startsWith("2 ")) index += 1;
    const mtime = statSync(path.join(repo, entryPath(field)), { throwIfNoEntry: false })?.mtimeMs ?? "missing";
    entries.push(`${field}\0${mtime}`);
  }
  const branch = header("branch.head") ?? "(unknown)";
  return {
    branch,
    head_sha: header("branch.oid") ?? "(unknown)",
    dirty_files: entries.length,
    status_hash: createHash("sha256").update([branch, ...entries].join("\n")).digest("hex"),
  };
}

function shortstat(stdout: string): { insertions: number; deletions: number } {
  const number = (pattern: RegExp) => Number(stdout.match(pattern)?.[1] ?? 0);
  return { insertions: number(/(\d+) insertions?\(\+\)/), deletions: number(/(\d+) deletions?\(-\)/) };
}

function listRepos(roots: string[]): string[] {
  return roots.flatMap((root) => {
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, ".git")))
        .map((entry) => path.join(root, entry.name));
    } catch {
      return [];
    }
  }).sort();
}

async function ingestGit(db: Database, roots: string[], now: Date, skipped: string[]): Promise<number> {
  const lastPulse = db.query("SELECT head_sha, status_hash FROM git_pulses WHERE repo_name = ? ORDER BY ts DESC LIMIT 1");
  const pulses = await Promise.all(listRepos(roots).map(async (repo): Promise<GitPulseRow | null> => {
    const repoName = path.basename(repo);
    const status = await git(repo, ["status", "--porcelain=v2", "--branch", "-z"]);
    if (!status.ok) {
      skipped.push(`git/${repoName}: git status failed`);
      return null;
    }
    const state = gitStateFromStatus(repo, status.stdout);
    const last = lastPulse.get(repoName) as Pick<GitPulseRow, "head_sha" | "status_hash"> | null;
    if (last && last.head_sha === state.head_sha && last.status_hash === state.status_hash) return null;
    const diff = await git(repo, ["diff", "HEAD", "--shortstat"]);
    return {
      ts: now.toISOString(),
      day: activityDay(now),
      repo_name: repoName,
      ...state,
      ...(diff.ok ? shortstat(diff.stdout) : { insertions: 0, deletions: 0 }),
    };
  }));
  const insert = db.query(`INSERT OR IGNORE INTO git_pulses VALUES (
    $ts, $day, $repo_name, $branch, $head_sha, $dirty_files, $insertions, $deletions, $status_hash)`);
  return db.transaction(() => pulses.reduce((sum, row) => sum + (row ? insert.run(row).changes : 0), 0))();
}

export async function runIngest(options: IngestOptions): Promise<IngestSummary> {
  const started = performance.now();
  const resolved: Required<IngestOptions> = { tempParent: tmpdir(), now: new Date(), fetch, connectModel: () => connectOllama(), ...options };
  const db = openActivityDb(resolved.dbPath);
  try {
    const skipped: string[] = [];
    const windowSamples = ingestSpool(db, resolved.spoolDir, resolved.now);
    const browserVisits = ingestBrowsers(db, resolved, skipped);
    const gitPulses = await ingestGit(db, resolved.gitRoots, resolved.now, skipped);
    const youtube = await enrichYoutube(db, resolved);
    return { windowSamples, browserVisits, gitPulses, youtube, skipped, durationMs: Math.round(performance.now() - started) };
  } finally {
    db.close();
  }
}

type YoutubeVideoKindRow = Pick<YoutubeVideoRow, "video_id" | "owner_kind" | "on_music" | "model_kind">;

/**
 * One day's digest from the warehouse, read-only. `presence` is the webcam's
 * check-ins for the day, or null when they couldn't be fetched.
 */
export function digestFromDb(dbPath: string, day: string, presence: PresenceFrame[] | null, now: Date, timeZone = appTimeZone()): DayActivityDigest {
  const db = new Database(dbPath, { readonly: true, strict: true });
  try {
    const samples = db.query(`SELECT ts, app_bundle_id, app_name, browser_url, window_title, key_idle_sec, mouse_idle_sec, scroll_idle_sec,
      audio_playing, keys_count, redacted FROM window_samples WHERE day = ? ORDER BY ts`).all(day) as DigestSample[];
    const visits = db.query(`SELECT browser, visited_at, domain, path, search_query FROM browser_visits
      WHERE day = ? AND (url LIKE 'http://%' OR url LIKE 'https://%') ORDER BY visited_at`).all(day) as DigestVisit[];
    const pulses = db.query("SELECT ts, repo_name, branch, dirty_files FROM git_pulses WHERE day = ? ORDER BY ts").all(day) as DigestPulse[];
    const seen = db.query("SELECT DISTINCT repo_name FROM git_pulses WHERE day < ?").all(day) as { repo_name: string }[];
    // The day before too, so audio just after midnight finds the video opened before it.
    const youtubeVisits = db.query(`SELECT visited_at, url, title FROM browser_visits WHERE day IN (?, ?)
      AND (url LIKE '%youtube.com/%' OR url LIKE '%youtu.be/%') ORDER BY visited_at`).all(shiftDay(day, -1), day) as AttributionVisit[];
    const videoKinds = new Map<string, YoutubeKind>();
    for (const video of db.query("SELECT video_id, owner_kind, on_music, model_kind FROM youtube_videos").all() as YoutubeVideoKindRow[]) {
      const kind = videoKind(video)?.kind;
      if (kind) videoKinds.set(video.video_id, kind);
    }
    return buildActivityDigest({
      day,
      generatedAt: now.toISOString(),
      timeZone,
      samples,
      visits,
      pulses,
      reposSeenBefore: new Set(seen.map((row) => row.repo_name)),
      presence,
      youtubeVisits,
      videoKinds,
    });
  } finally {
    db.close();
  }
}

export type DigestSyncOptions = {
  dbPath: string;
  /** The Tally origin that serves `/plan`, from `$TALLY_BASE_URL`. Null skips the sync. */
  baseUrl: string | null;
  token: string | null;
  now?: Date;
  fetch?: typeof fetch;
};

export type DigestSyncDay = { day: string; sent: boolean; presence: boolean; detail?: string };
export type DigestSyncResult = { skipped: string } | { days: DigestSyncDay[] };

const SYNC_TIMEOUT_MS = 10_000;
const syncCursor = (day: string) => `digest/${day}`;

async function fetchPresence(options: Required<DigestSyncOptions>, day: string): Promise<PresenceFrame[] | null> {
  try {
    const response = await options.fetch(`${options.baseUrl}/api/plan?presence=${day}`, {
      headers: { authorization: `Bearer ${options.token}` },
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const { frames } = (await response.json()) as { frames?: unknown };
    if (!Array.isArray(frames)) return null;
    return frames.filter((frame): frame is PresenceFrame =>
      Number.isInteger(frame?.minute) && typeof frame?.present === "boolean");
  } catch {
    return null;
  }
}

/**
 * Sends today's digest, and yesterday's until one sent after midnight has
 * landed, so the last minutes of a day are never lost to sleep. Never throws:
 * the Mac keeps capturing while Tally is unreachable, and the next run retries.
 */
export async function syncDigests(options: DigestSyncOptions): Promise<DigestSyncResult> {
  if (!options.baseUrl) return { skipped: "TALLY_BASE_URL is not set" };
  if (!options.token) return { skipped: "no app token" };
  const resolved: Required<DigestSyncOptions> = { now: new Date(), fetch, ...options, baseUrl: options.baseUrl.replace(/\/+$/, ""), token: options.token };
  const today = activityDay(resolved.now);
  const yesterday = shiftDay(today, -1);
  const reader = new Database(resolved.dbPath, { readonly: true, strict: true });
  const settled = reader.query("SELECT cursor FROM ingest_cursors WHERE source = ?").get(syncCursor(yesterday)) as { cursor: string } | null;
  reader.close();
  const days = settled && activityDay(new Date(settled.cursor)) > yesterday ? [today] : [yesterday, today];

  const results: DigestSyncDay[] = [];
  for (const day of days) {
    const presence = await fetchPresence(resolved, day);
    try {
      const digest = digestFromDb(resolved.dbPath, day, presence, resolved.now);
      const response = await resolved.fetch(`${resolved.baseUrl}/api/plan/activity`, {
        method: "PUT",
        headers: { authorization: `Bearer ${resolved.token}`, "content-type": "application/json" },
        body: JSON.stringify(digest),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const writer = openActivityDb(resolved.dbPath);
      try {
        writeCursor(writer, syncCursor(day), resolved.now.toISOString(), resolved.now);
      } finally {
        writer.close();
      }
      results.push({ day, sent: true, presence: presence !== null });
    } catch (error) {
      results.push({ day, sent: false, presence: presence !== null, detail: (error as Error).message });
    }
  }
  return { days: results };
}

/** Days of notes mirrored each run, today included. Notes on older days keep the labels they last had. */
const NOTE_LABEL_DAYS = 14;

export type NoteLabelSyncResult = { skipped: string } | { failed: string } | { since: string; notes: number; upserted: number; removed: number };

/**
 * Mirrors the owner's tagged day notes from the last NOTE_LABEL_DAYS days into
 * case_labels as `note:<id>` rows. Converges on what the server holds: a new or
 * edited note upserts its row, and a deleted or untagged one loses it. Labels
 * the CLI wrote are never touched. Never throws, and an unreachable server or a
 * reply that doesn't parse changes nothing, so an offline run can't erase labels.
 */
export async function syncNoteLabels(options: DigestSyncOptions): Promise<NoteLabelSyncResult> {
  if (!options.baseUrl) return { skipped: "TALLY_BASE_URL is not set" };
  if (!options.token) return { skipped: "no app token" };
  const now = options.now ?? new Date();
  const since = shiftDay(activityDay(now), -(NOTE_LABEL_DAYS - 1));
  let rows: CaseLabelRow[];
  try {
    const response = await (options.fetch ?? fetch)(`${options.baseUrl.replace(/\/+$/, "")}/api/plan?notesSince=${since}`, {
      headers: { authorization: `Bearer ${options.token}` },
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { notes } = (await response.json()) as { notes?: unknown };
    if (!Array.isArray(notes)) throw new Error("reply has no notes");
    rows = notes.map(parseDayNote).filter((note) => note.day >= since).flatMap((note) => noteLabelRow(note) ?? []);
  } catch (error) {
    return { failed: (error as Error).message };
  }
  const db = openActivityDb(options.dbPath);
  try {
    // Unchanged rows aren't rewritten, so `upserted` counts real changes and a repeat run reports 0.
    const upsert = db.query(`INSERT INTO case_labels VALUES ($id, $day, $start_minute, $end_minute, $label, $bottleneck_match, $note, $created_at)
      ON CONFLICT (id) DO UPDATE SET day = excluded.day, start_minute = excluded.start_minute, end_minute = excluded.end_minute,
        label = excluded.label, note = excluded.note, created_at = excluded.created_at
      WHERE (day, start_minute, end_minute, label, note, created_at)
        IS NOT (excluded.day, excluded.start_minute, excluded.end_minute, excluded.label, excluded.note, excluded.created_at)`);
    const mirrored = db.query("SELECT id FROM case_labels WHERE substr(id, 1, ?) = ? AND day >= ?");
    const remove = db.query("DELETE FROM case_labels WHERE id = ?");
    return db.transaction(() => {
      const upserted = rows.reduce((sum, row) => sum + upsert.run(row).changes, 0);
      const kept = new Set(rows.map((row) => row.id));
      const stale = (mirrored.all(NOTE_LABEL_PREFIX.length, NOTE_LABEL_PREFIX, since) as { id: string }[]).filter((row) => !kept.has(row.id));
      for (const row of stale) remove.run(row.id);
      return { since, notes: rows.length, upserted, removed: stale.length };
    })();
  } finally {
    db.close();
  }
}

/** The Mac apps' token: `$TALLY_APP_TOKEN`, else the file the voice worker and film maker read. */
function appToken(): string | null {
  if (process.env.TALLY_APP_TOKEN?.trim()) return process.env.TALLY_APP_TOKEN.trim();
  try {
    return readFileSync(process.env.TALLY_TOKEN_FILE || path.join(homedir(), ".config", "work-live", "app-token"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  // Every run is one pass. --once is accepted so the collector and ingest share one verification command.
  const { values } = parseArgs({
    options: { db: { type: "string" }, spool: { type: "string" }, once: { type: "boolean" } },
    strict: true,
  });
  process.umask(0o077);
  const defaults = activityPaths();
  const gitRoots = (process.env.TALLY_GIT_ROOTS || path.join(homedir(), "Developer")).split(":").filter(Boolean);
  const summary = await runIngest({
    dbPath: values.db ?? defaults.db,
    spoolDir: values.spool ?? defaults.spool,
    home: homedir(),
    gitRoots,
  });
  const remote = { dbPath: values.db ?? defaults.db, baseUrl: process.env.TALLY_BASE_URL?.trim() || null, token: appToken() };
  const digest = await syncDigests(remote);
  const notes = await syncNoteLabels(remote);
  console.log(JSON.stringify({ at: new Date().toISOString(), ...summary, digest, notes }));
}
