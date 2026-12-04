import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openActivityDb, type BrowserVisitRow, type GitPulseRow, type WindowSampleRow } from "@/lib/activity-schema";
import { formatMinute } from "@/lib/activity-cases";
import { shiftDay } from "@/lib/time";

// A synthetic week for the perf budget: 25,000 two-second samples a day from
// 06:00 local (Etc/GMT+7), in 20-minute cycles of coding, a 30-second YouTube
// switch, an X visit, and 200 seconds idle at the desk.

const SAMPLES_PER_DAY = 25_000;
const CYCLE_SEC = 1_200;
const LABELS = 100;

type Phase = { from: number; to: number; changes: (offsetSec: number, cycle: number) => Partial<WindowSampleRow> };

const chrome = (url: string, title: string) => ({ app_bundle_id: "com.google.Chrome", app_name: "Google Chrome", browser_url: url, window_title: title, keys_count: 0, key_idle_sec: 20 });
const PHASES: readonly Phase[] = [
  { from: 840, to: 870, changes: () => chrome("https://www.youtube.com/watch?v=song", "Song - YouTube") },
  { from: 930, to: 990, changes: (_, cycle) => cycle % 2 === 0
    ? chrome(`https://x.com/search?q=query${cycle}`, `query${cycle} - Search / X`)
    : { ...chrome("https://x.com/home", "Home / X"), scrolls_count: 3 } },
  { from: 1000, to: 1200, changes: (offset) => ({ keys_count: 0, key_idle_sec: offset - 1000, mouse_idle_sec: offset - 1000, scroll_idle_sec: offset - 1000 }) },
];

function sampleRow(day: string, ms: number, changes: Partial<WindowSampleRow>): WindowSampleRow {
  return {
    ts: new Date(ms).toISOString(),
    day,
    app_bundle_id: "com.todesktop.cursor",
    app_name: "Cursor",
    window_title: "lib/activity-cases.ts",
    focused_role: "AXTextArea",
    browser_url: null,
    key_idle_sec: 0.4,
    mouse_idle_sec: 5,
    scroll_idle_sec: 30,
    audio_playing: 1,
    keys_count: 4,
    backspaces_count: 0,
    clicks_count: 0,
    scrolls_count: 0,
    redacted: 0,
    ...changes,
  };
}

/** Writes `days` days from `firstDay` into a fresh activity.db, and one presence file per day into `presenceDir`. */
export function writeWeekFixture(dbPath: string, presenceDir: string, firstDay = "2026-11-23", days = 7): { days: string[] } {
  mkdirSync(presenceDir, { recursive: true });
  const db = openActivityDb(dbPath);
  const insertSample = db.query(`INSERT INTO window_samples VALUES ($ts, $day, $app_bundle_id, $app_name, $window_title, $focused_role, $browser_url,
    $key_idle_sec, $mouse_idle_sec, $scroll_idle_sec, $audio_playing, $keys_count, $backspaces_count, $clicks_count, $scrolls_count, $redacted)`);
  const insertVisit = db.query(`INSERT INTO browser_visits VALUES ($browser, $profile, $visit_id, $visited_at, $day, $url, $domain, $path,
    $title, $search_query, $transition_type, $visit_duration_ms)`);
  const insertPulse = db.query(`INSERT INTO git_pulses VALUES ($ts, $day, $repo_name, $branch, $head_sha, $dirty_files, $insertions, $deletions, $status_hash)`);
  const insertLabel = db.query(`INSERT INTO case_labels VALUES ($id, $day, $start_minute, $end_minute, $label, $bottleneck_match, $note, $created_at)`);
  const dayKeys = Array.from({ length: days }, (_, index) => shiftDay(firstDay, index));
  let visitId = 0;
  db.transaction(() => {
    dayKeys.forEach((day, dayIndex) => {
      const startMs = new Date(`${day}T06:00:00.000-07:00`).getTime();
      for (let index = 0; index < SAMPLES_PER_DAY; index += 1) {
        const second = index * 2;
        const offset = second % CYCLE_SEC;
        const cycle = Math.floor(second / CYCLE_SEC);
        const phase = PHASES.find((candidate) => offset >= candidate.from && offset < candidate.to);
        insertSample.run(sampleRow(day, startMs + second * 1000, phase ? phase.changes(offset, cycle) : {}));
      }
      const cycles = Math.ceil((SAMPLES_PER_DAY * 2) / CYCLE_SEC);
      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const cycleMs = startMs + cycle * CYCLE_SEC * 1000;
        for (let page = 0; page < 10; page += 1) {
          const url = page === 0 ? `https://x.com/search?q=query${cycle}` : `https://docs.example.com/page/${page}?ref=${cycle}`;
          const parsed = new URL(url);
          const row: BrowserVisitRow = {
            browser: "chrome",
            profile: "Default",
            visit_id: (visitId += 1),
            visited_at: new Date(cycleMs + (page === 0 ? 930_000 : page * 60_000)).toISOString(),
            day,
            url,
            domain: parsed.hostname,
            path: parsed.pathname,
            title: `Page ${page}`,
            search_query: page === 0 ? `query${cycle}` : null,
            transition_type: "link",
            visit_duration_ms: null,
          };
          insertVisit.run(row);
        }
        for (const [minute, repo] of [[2, "tally"], [12, cycle % 3 === 0 ? "cortal" : "tally"]] as const) {
          const row: GitPulseRow = {
            ts: new Date(cycleMs + minute * 60_000).toISOString(),
            day,
            repo_name: repo,
            branch: "main",
            head_sha: "abc123",
            dirty_files: 3,
            insertions: 20,
            deletions: 4,
            status_hash: "0".repeat(64),
          };
          insertPulse.run(row);
        }
      }
      // Labels on the first cycles: the YouTube switch, the X visit, then the idle stretch.
      const labelsPerDay = Math.ceil(LABELS / days);
      for (let cycle = 0; cycle < Math.min(labelsPerDay, LABELS - dayIndex * labelsPerDay); cycle += 1) {
        const base = 360 + cycle * 20;
        const [start, end, label] = [
          [base + 14, base + 15, "music_switch"],
          [base + 15, base + 17, cycle % 2 === 0 ? "research" : "drift"],
          [base + 17, base + 20, cycle % 4 === 2 ? "phone_drift" : "paper_writing"],
        ][cycle % 3] as [number, number, string];
        insertLabel.run({
          id: `${day}/${formatMinute(start)}-${formatMinute(end)}`,
          day,
          start_minute: start,
          end_minute: end,
          label,
          bottleneck_match: null,
          note: "",
          created_at: new Date(startMs).toISOString(),
        });
      }
      const frames = Array.from({ length: 288 }, (_, index) => ({ minute: index * 5, present: true }));
      writeFileSync(path.join(presenceDir, `${day}.json`), JSON.stringify({ frames }));
    });
  })();
  db.close();
  return { days: dayKeys };
}
