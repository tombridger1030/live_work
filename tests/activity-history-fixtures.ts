import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

// Minimal browser history databases with the columns the real browsers use.

export type FixtureVisit = {
  id: number;
  url: string;
  title?: string | null;
  at: string;
  transition?: number;
  durationUs?: number;
  /** Chromium: a sync GUID marks a visit from another device. Safari: a non-zero origin does. */
  otherDevice?: boolean;
};

export const chromiumMicros = (iso: string) => (Date.parse(iso) + 11_644_473_600_000) * 1000;
export const safariSeconds = (iso: string) => (Date.parse(iso) - 978_307_200_000) / 1000;

export function openChromiumHistory(file: string): Database {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec(`
    CREATE TABLE IF NOT EXISTS urls (id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR);
    CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL,
      visit_time INTEGER NOT NULL, transition INTEGER DEFAULT 0 NOT NULL,
      visit_duration INTEGER DEFAULT 0 NOT NULL, originator_cache_guid TEXT);`);
  return db;
}

export function addChromiumVisits(db: Database, visits: FixtureVisit[]): void {
  for (const visit of visits) {
    const { lastInsertRowid } = db.query("INSERT INTO urls (url, title) VALUES (?, ?)").run(visit.url, visit.title ?? null);
    db.query("INSERT INTO visits (id, url, visit_time, transition, visit_duration, originator_cache_guid) VALUES (?, ?, ?, ?, ?, ?)")
      .run(visit.id, lastInsertRowid, chromiumMicros(visit.at), visit.transition ?? 0, visit.durationUs ?? 0, visit.otherDevice ? "guid-1" : "");
  }
}

export function writeChromiumHistory(file: string, visits: FixtureVisit[]): void {
  const db = openChromiumHistory(file);
  addChromiumVisits(db, visits);
  db.close();
}

/** Opens a Safari history in WAL mode with checkpoints off, so rows stay in the -wal file while it is open. */
export function openSafariHistory(file: string): Database {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE IF NOT EXISTS history_items (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS history_visits (id INTEGER PRIMARY KEY AUTOINCREMENT, history_item INTEGER NOT NULL,
      visit_time REAL NOT NULL, title TEXT NULL, origin INTEGER NOT NULL DEFAULT 0);`);
  return db;
}

export function addSafariVisits(db: Database, visits: FixtureVisit[]): void {
  for (const visit of visits) {
    db.query("INSERT OR IGNORE INTO history_items (url) VALUES (?)").run(visit.url);
    const item = db.query("SELECT id FROM history_items WHERE url = ?").get(visit.url) as { id: number };
    db.query("INSERT INTO history_visits (id, history_item, visit_time, title, origin) VALUES (?, ?, ?, ?, ?)")
      .run(visit.id, item.id, safariSeconds(visit.at), visit.title ?? null, visit.otherDevice ? 1 : 0);
  }
}
