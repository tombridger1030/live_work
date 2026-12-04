import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { activityDay, type BrowserName, type BrowserVisitRow } from "@/lib/activity-schema";

// Reads browser history from temp copies. The browser's own files are only
// ever copied, never opened, so a running browser is never locked or changed.

export type HistoryFormat = "chromium" | "safari";

export type HistoryProfile = {
  browser: BrowserName;
  format: HistoryFormat;
  profile: string;
  file: string;
};

export type HistoryBatch = {
  visits: BrowserVisitRow[];
  /** The highest visit id read, including visits skipped as from another device. */
  lastVisitId: number;
};

type BrowserSource = { browser: BrowserName; format: HistoryFormat; dir: string };

/** Chromium sources hold one `<profile>/History` per profile; Safari holds one `History.db`. */
export const BROWSER_SOURCES: readonly BrowserSource[] = [
  { browser: "aside", format: "chromium", dir: "Library/Application Support/Aside" },
  { browser: "ardia", format: "chromium", dir: "Library/Application Support/com.ardia.browser/Chromium" },
  { browser: "chrome", format: "chromium", dir: "Library/Application Support/Google/Chrome" },
  { browser: "safari", format: "safari", dir: "Library/Safari" },
];

export const HISTORY_TEMP_PREFIX = "tally-history-";
const SAFARI_PROFILE = "default";

/** False only when the file is known to be absent. Unreadable (for example without Full Disk Access) counts as present so the read reports why. */
function mayExist(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return true;
  }
}

function profileDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

export function discoverHistoryProfiles(home = homedir()): HistoryProfile[] {
  return BROWSER_SOURCES.flatMap(({ browser, format, dir }) => {
    const root = path.join(home, dir);
    const candidates = format === "safari"
      ? [{ profile: SAFARI_PROFILE, file: path.join(root, "History.db") }]
      : profileDirs(root).map((profile) => ({ profile, file: path.join(root, profile, "History") }));
    return candidates.filter(({ file }) => mayExist(file)).map((candidate) => ({ browser, format, ...candidate }));
  });
}

const CHROMIUM_EPOCH_OFFSET_MS = 11_644_473_600_000;
const SAFARI_EPOCH_OFFSET_MS = 978_307_200_000;

/** Chromium stores microseconds since 1601-01-01 UTC. */
export function chromiumTimeToMs(microseconds: number): number {
  return Math.floor(microseconds / 1000) - CHROMIUM_EPOCH_OFFSET_MS;
}

/** Safari stores seconds since 2001-01-01 UTC. */
export function safariTimeToMs(seconds: number): number {
  return Math.floor(seconds * 1000) + SAFARI_EPOCH_OFFSET_MS;
}

type SearchRoute = { host: RegExp; path: string; param: string };

const SEARCH_ROUTES: readonly SearchRoute[] = [
  { host: /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/, path: "/search", param: "q" },
  { host: /^(www\.)?perplexity\.ai$/, path: "/search", param: "q" },
  { host: /^(www\.|m\.)?youtube\.com$/, path: "/results", param: "search_query" },
  { host: /^(www\.|mobile\.)?(x|twitter)\.com$/, path: "/search", param: "q" },
  { host: /^(www\.)?github\.com$/, path: "/search", param: "q" },
];

/** The query typed into a known search page, or null. */
export function searchQuery(url: URL): string | null {
  const route = SEARCH_ROUTES.find((candidate) => candidate.host.test(url.hostname) && url.pathname === candidate.path);
  const query = route ? url.searchParams.get(route.param)?.trim() : undefined;
  return query || null;
}

// Chromium's core page transition is the low byte of `visits.transition`.
const CHROMIUM_TRANSITIONS = [
  "link", "typed", "auto_bookmark", "auto_subframe", "manual_subframe", "generated",
  "auto_toplevel", "form_submit", "reload", "keyword", "keyword_generated",
] as const;

export function chromiumTransition(transition: number): string | null {
  return CHROMIUM_TRANSITIONS[transition & 0xff] ?? null;
}

type RawVisit = {
  id: number;
  visitedAtMs: number;
  url: string;
  title: string | null;
  transition: string | null;
  durationMs: number | null;
  fromThisDevice: boolean;
};

const chromiumRowSchema = z.object({
  id: z.number().int().positive(),
  visit_time: z.number(),
  transition: z.number().int(),
  visit_duration: z.number(),
  originator_cache_guid: z.string().nullable(),
  url: z.string(),
  title: z.string().nullable(),
});

// visit_duration is 0 when Chromium never recorded one, so 0 reads as unknown.
// A non-empty originator_cache_guid marks a visit synced from another device.
const CHROMIUM_VISITS_SQL = `
  SELECT v.id, v.visit_time, v.transition, v.visit_duration, v.originator_cache_guid, u.url, u.title
  FROM visits v JOIN urls u ON u.id = v.url
  WHERE v.id > ? ORDER BY v.id`;

function readChromium(db: Database, afterVisitId: number): RawVisit[] {
  return db.query(CHROMIUM_VISITS_SQL).all(afterVisitId).flatMap((value) => {
    const parsed = chromiumRowSchema.safeParse(value);
    if (!parsed.success) return [];
    const row = parsed.data;
    return [{
      id: row.id,
      visitedAtMs: chromiumTimeToMs(row.visit_time),
      url: row.url,
      title: row.title,
      transition: chromiumTransition(row.transition),
      durationMs: row.visit_duration > 0 ? Math.round(row.visit_duration / 1000) : null,
      fromThisDevice: !row.originator_cache_guid,
    }];
  });
}

const safariRowSchema = z.object({
  id: z.number().int().positive(),
  visit_time: z.number(),
  title: z.string().nullable(),
  origin: z.number().int(),
  url: z.string(),
});

// origin 0 is a visit on this Mac; other values arrived through iCloud from another device.
const SAFARI_VISITS_SQL = `
  SELECT v.id, v.visit_time, v.title, v.origin, i.url
  FROM history_visits v JOIN history_items i ON i.id = v.history_item
  WHERE v.id > ? ORDER BY v.id`;

function readSafari(db: Database, afterVisitId: number): RawVisit[] {
  return db.query(SAFARI_VISITS_SQL).all(afterVisitId).flatMap((value) => {
    const parsed = safariRowSchema.safeParse(value);
    if (!parsed.success) return [];
    const row = parsed.data;
    return [{
      id: row.id,
      visitedAtMs: safariTimeToMs(row.visit_time),
      url: row.url,
      title: row.title,
      transition: null,
      durationMs: null,
      fromThisDevice: row.origin === 0,
    }];
  });
}

// A row off this shape is dropped rather than failing the profile, so one odd
// row cannot stall its cursor.
const HISTORY_READERS: Record<HistoryFormat, (db: Database, afterVisitId: number) => RawVisit[]> = {
  chromium: readChromium,
  safari: readSafari,
};

function visitRow(profile: HistoryProfile, visit: RawVisit): BrowserVisitRow | null {
  const visitedAt = new Date(visit.visitedAtMs);
  if (Number.isNaN(visitedAt.getTime())) return null;
  let url: URL | null = null;
  try {
    url = new URL(visit.url);
  } catch {
    url = null;
  }
  return {
    browser: profile.browser,
    profile: profile.profile,
    visit_id: visit.id,
    visited_at: visitedAt.toISOString(),
    day: activityDay(visitedAt),
    url: visit.url,
    domain: url?.hostname ?? "",
    path: url?.pathname ?? "",
    title: visit.title || null,
    search_query: url ? searchQuery(url) : null,
    transition_type: visit.transition,
    visit_duration_ms: visit.durationMs,
  };
}

function copyIfPresent(from: string, to: string): void {
  try {
    copyFileSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Reads visits newer than `afterVisitId` from a temp copy of the profile's
 * history, keeping only visits made on this Mac. The copy is deleted before
 * this returns or throws.
 */
export function readHistoryVisits(profile: HistoryProfile, afterVisitId: number, tempParent = tmpdir()): HistoryBatch {
  const dir = mkdtempSync(path.join(tempParent, HISTORY_TEMP_PREFIX));
  try {
    const copy = path.join(dir, path.basename(profile.file));
    copyFileSync(profile.file, copy);
    // The -shm index is left behind on purpose. SQLite rebuilds it from the
    // copied -wal, while a copied live index could describe a different WAL.
    copyIfPresent(`${profile.file}-wal`, `${copy}-wal`);
    copyIfPresent(`${profile.file}-journal`, `${copy}-journal`);
    // Read-write, on the copy only, so SQLite can replay a copied WAL or journal.
    const db = new Database(copy);
    try {
      const raw = HISTORY_READERS[profile.format](db, afterVisitId);
      const visits = raw.flatMap((visit) => {
        const row = visit.fromThisDevice ? visitRow(profile, visit) : null;
        return row ? [row] : [];
      });
      return { visits, lastVisitId: raw.at(-1)?.id ?? afterVisitId };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
