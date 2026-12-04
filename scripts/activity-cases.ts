import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  CASE_LABELS,
  evaluateRulesOnCases,
  extractReviewCases,
  foregroundTimeline,
  formatMinute,
  isCaseLabel,
  matchLabels,
  parseMinute,
  redactCase,
  type EvalReport,
  type OwnerLabel,
  type ReviewCase,
  type VideoFacts,
} from "@/lib/activity-cases";
import {
  ACTIVITY_SCHEMA_VERSION,
  activityPaths,
  caseLabelRowSchema,
  openActivityDb,
  type BrowserVisitRow,
  type GitPulseRow,
  type WindowSampleRow,
  type YoutubeVideoRow,
} from "@/lib/activity-schema";
import type { PresenceFrame } from "@/lib/plan-actuals";
import { isValidDayKey } from "@/lib/time";
import { evaluateKindTags, isYoutubeKind, YOUTUBE_KINDS, youtubeVideo, type KindEval, type YoutubeKind } from "@/lib/youtube";

// Local case review over activity.db. Reads open the database read-only; only
// `label` and `kind` write, to case_labels and youtube_videos.owner_kind. Webcam presence comes from a folder
// of `<day>.json` files or the Tally origin, and a missing source only means no
// at-desk-off-Mac cases.

const DEFAULT_ORIGIN = "https://tally-focus.vercel.app";

const USAGE = `Usage:
  bun scripts/activity-cases.ts inspect <YYYY-MM-DD>
  bun scripts/activity-cases.ts label <YYYY-MM-DD> <HH:MM> <HH:MM> <label> [--bottleneck=yes|no] [--note "..."]
  bun scripts/activity-cases.ts kind <video-id|youtube-url> <kind>
  bun scripts/activity-cases.ts export <out.json> [--redact]
  bun scripts/activity-cases.ts eval

Options:
  --db <file>               activity.db (default: ${activityPaths().db})
  --presence-dir <dir>      read webcam frames from <dir>/<YYYY-MM-DD>.json ({ "frames": [{ "minute", "present" }] })
  --presence-origin <url>   read them from <url>/api/plan?presence=<day> (default: $TALLY_BASE_URL or ${DEFAULT_ORIGIN})
  --no-presence             skip webcam frames

Labels: ${CASE_LABELS.join(", ")}
Video kinds: ${YOUTUBE_KINDS.join(", ")}`;
const PRESENCE_TIMEOUT_MS = 5_000;
const TIMELINE_MIN_SEC = 30;
const LIST_LIMIT = 12;

export class UsageError extends Error {}

export type PresenceSource = { dir: string } | { origin: string; token: string };
export type Presence = { frames: PresenceFrame[] | null; note: string };

const presenceBodySchema = z.object({
  frames: z.array(z.object({ minute: z.number().int().min(0).max(1439), present: z.boolean() })),
});

/** The day's webcam frames, or null frames with the reason. Never throws. */
export async function loadPresence(day: string, source: PresenceSource | null): Promise<Presence> {
  if (!source) return { frames: null, note: "presence off" };
  try {
    if ("dir" in source) {
      const file = path.join(source.dir, `${day}.json`);
      if (!existsSync(file)) return { frames: null, note: `no ${file}` };
      const { frames } = presenceBodySchema.parse(JSON.parse(readFileSync(file, "utf8")));
      return { frames, note: `${frames.length} frames from ${file}` };
    }
    const response = await fetch(`${source.origin}/api/plan?presence=${day}`, {
      headers: { Authorization: `Bearer ${source.token}` },
      signal: AbortSignal.timeout(PRESENCE_TIMEOUT_MS),
    });
    if (!response.ok) return { frames: null, note: `${source.origin} answered ${response.status}` };
    const { frames } = presenceBodySchema.parse(await response.json());
    return { frames, note: `${frames.length} frames from ${source.origin}` };
  } catch (error) {
    return { frames: null, note: `presence unavailable: ${(error as Error).message}` };
  }
}

/** The app token, as the Mac apps find it: `$TALLY_APP_TOKEN`, else `$TALLY_TOKEN_FILE` or `~/.config/work-live/app-token`. */
function appToken(env: Readonly<Record<string, string | undefined>>): string | null {
  if (env.TALLY_APP_TOKEN) return env.TALLY_APP_TOKEN;
  const file = env.TALLY_TOKEN_FILE || path.join(homedir(), ".config", "work-live", "app-token");
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Opens activity.db read-only and checks its schema version. Rows are not
 * parsed one by one: ingest validated each before writing it, and parsing a
 * week of samples again would take most of the eval budget.
 */
export function openReadOnly(file: string): Database {
  if (!existsSync(file)) throw new UsageError(`No activity database at ${file}. Run agent/activity/ingest.ts first, or pass --db.`);
  const db = new Database(file, { readonly: true, strict: true });
  const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (version !== ACTIVITY_SCHEMA_VERSION) {
    db.close();
    throw new UsageError(`${file} has schema version ${version}; this command reads version ${ACTIVITY_SCHEMA_VERSION}.`);
  }
  return db;
}

export function readDay(db: Database, day: string): { samples: WindowSampleRow[]; visits: BrowserVisitRow[]; pulses: GitPulseRow[] } {
  return {
    samples: db.query("SELECT * FROM window_samples WHERE day = ? ORDER BY ts").all(day) as WindowSampleRow[],
    visits: db.query("SELECT * FROM browser_visits WHERE day = ? ORDER BY visited_at").all(day) as BrowserVisitRow[],
    pulses: db.query("SELECT * FROM git_pulses WHERE day = ? ORDER BY ts").all(day) as GitPulseRow[],
  };
}

/** Every video ingest has seen, by ID. A few thousand rows at most. */
export function readVideos(db: Database): Map<string, VideoFacts> {
  const rows = db.query("SELECT video_id, title, channel, on_music, model_kind, owner_kind FROM youtube_videos").all() as
    (VideoFacts & { video_id: string })[];
  return new Map(rows.map(({ video_id: id, ...facts }) => [id, facts]));
}

/** Sets the owner's kind for a video. The model never overwrites it, and `eval` scores the model against it. */
export function saveKind(file: string, video: string, kind: string, now: Date): { id: string; kind: YoutubeKind } {
  const id = youtubeVideo(video)?.id ?? (/^[A-Za-z0-9_-]{11}$/.test(video) ? video : null);
  if (!id) throw new UsageError(`Not a YouTube video ID or URL: ${video}`);
  if (!isYoutubeKind(kind)) throw new UsageError(`Unknown kind ${kind}. Use one of: ${YOUTUBE_KINDS.join(", ")}`);
  if (!existsSync(file)) throw new UsageError(`No activity database at ${file}. Run agent/activity/ingest.ts first, or pass --db.`);
  const db = openActivityDb(file);
  try {
    const { changes } = db.query("UPDATE youtube_videos SET owner_kind = ?, corrected_at = ? WHERE video_id = ?").run(kind, now.toISOString(), id);
    if (changes === 0) throw new UsageError(`No video ${id} in ${file} yet. Ingest adds it once a visit or sample shows it.`);
  } finally {
    db.close();
  }
  return { id, kind };
}

const ownerLabelSchema = caseLabelRowSchema.transform((row, context): OwnerLabel => {
  if (isCaseLabel(row.label)) return { ...row, label: row.label };
  context.addIssue({ code: "custom", message: `Unknown label ${row.label}. Use one of: ${CASE_LABELS.join(", ")}` });
  return z.NEVER;
});

export function readLabels(db: Database): OwnerLabel[] {
  return db.query("SELECT * FROM case_labels ORDER BY day, start_minute, end_minute").all().map((row) => ownerLabelSchema.parse(row));
}

export type LabelArgs = { day: string; from: string; to: string; label: string; bottleneck?: string; note?: string };

/** Validates a `label` command into the row it writes. The id is the window, so labeling it again replaces the label. */
export function parseLabel(args: LabelArgs, now: Date): OwnerLabel {
  if (!isValidDayKey(args.day)) throw new UsageError(`Bad day ${args.day}. Use YYYY-MM-DD.`);
  const start = parseMinute(args.from);
  const end = parseMinute(args.to);
  if (start === null || end === null) throw new UsageError(`Bad time ${start === null ? args.from : args.to}. Use HH:MM.`);
  if (end <= start) throw new UsageError(`${args.to} is not after ${args.from}.`);
  if (!isCaseLabel(args.label)) throw new UsageError(`Unknown label ${args.label}. Use one of: ${CASE_LABELS.join(", ")}`);
  if (args.bottleneck !== undefined && args.bottleneck !== "yes" && args.bottleneck !== "no") {
    throw new UsageError(`--bottleneck takes yes or no, not ${args.bottleneck}.`);
  }
  return ownerLabelSchema.parse({
    id: `${args.day}/${args.from}-${args.to}`,
    day: args.day,
    start_minute: start,
    end_minute: end,
    label: args.label,
    bottleneck_match: args.bottleneck === undefined ? null : args.bottleneck === "yes" ? 1 : 0,
    note: args.note ?? "",
    created_at: now.toISOString(),
  });
}

export function saveLabel(file: string, label: OwnerLabel): void {
  if (!existsSync(file)) throw new UsageError(`No activity database at ${file}. Run agent/activity/ingest.ts first, or pass --db.`);
  const db = openActivityDb(file);
  try {
    db.query(`INSERT INTO case_labels VALUES ($id, $day, $start_minute, $end_minute, $label, $bottleneck_match, $note, $created_at)
      ON CONFLICT (id) DO UPDATE SET label = excluded.label, bottleneck_match = excluded.bottleneck_match,
        note = excluded.note, created_at = excluded.created_at`).run(label);
  } finally {
    db.close();
  }
}

/** Cases for each day, extracted the same way `inspect` shows them. */
export async function casesForDays(db: Database, days: readonly string[], source: PresenceSource | null): Promise<ReviewCase[]> {
  const presence = await Promise.all(days.map((day) => loadPresence(day, source)));
  const videos = readVideos(db);
  return days.flatMap((day, index) => extractReviewCases({ day, ...readDay(db, day), presence: presence[index].frames, videos }));
}

export type ExportedLabel = {
  id: string;
  day: string;
  start: string;
  end: string;
  label: string;
  bottleneck: boolean | null;
  note: string;
  cases: ReviewCase[];
};

export type ExportDocument = { exportedAt: string; redacted: boolean; labels: ExportedLabel[] };

/** Every label with the cases it was matched to. `redact` strips query strings, titles and search queries. */
export function buildExport(labels: readonly OwnerLabel[], cases: readonly ReviewCase[], redact: boolean, now: Date): ExportDocument {
  const byLabel = new Map<string, ReviewCase[]>();
  for (const { case: reviewCase, label } of matchLabels(cases, labels).labeled) {
    byLabel.set(label.id, [...(byLabel.get(label.id) ?? []), redact ? redactCase(reviewCase) : reviewCase]);
  }
  return {
    exportedAt: now.toISOString(),
    redacted: redact,
    labels: labels.map((label) => ({
      id: label.id,
      day: label.day,
      start: formatMinute(label.start_minute),
      end: formatMinute(label.end_minute),
      label: label.label,
      bottleneck: label.bottleneck_match === null ? null : label.bottleneck_match === 1,
      note: label.note,
      cases: byLabel.get(label.id) ?? [],
    })),
  };
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

function listed(values: readonly string[]): string {
  const shown = values.slice(0, LIST_LIMIT).map((value) => JSON.stringify(value)).join(", ");
  return values.length > LIST_LIMIT ? `${shown}, +${values.length - LIST_LIMIT} more` : shown;
}

function inputLine(input: ReviewCase["input"]): string {
  const counts = input.keys === null
    ? "no input counts"
    : `keys ${input.keys}, backspaces ${input.backspaces}, clicks ${input.clicks}, scrolls ${input.scrolls}`;
  return `${input.samples} samples, ${input.typingSamples} with typing, ${counts}`;
}

export function renderInspect(day: string, rows: ReturnType<typeof readDay>, presence: Presence, cases: readonly ReviewCase[], labels: readonly OwnerLabel[]): string {
  const lines = [
    `${day}: ${rows.samples.length} samples, ${rows.visits.length} browser visits, ${rows.pulses.length} git pulses. Presence: ${presence.note}.`,
    "",
  ];
  const timeline = foregroundTimeline(rows.samples);
  const shown = timeline.filter((entry) => entry.dwellSec >= TIMELINE_MIN_SEC);
  lines.push(`Timeline (${shown.length} stretches of ${TIMELINE_MIN_SEC}s or more, ${timeline.length - shown.length} shorter hidden)`);
  for (const entry of shown) {
    const detail = [entry.title && JSON.stringify(entry.title), entry.url && entry.url !== entry.title ? entry.url : null].filter(Boolean).join(" ");
    lines.push(`  ${formatMinute(entry.startMinute)}-${formatMinute(entry.endMinute)} ${duration(entry.dwellSec).padStart(5)}  ${entry.label}  typing ${entry.input.typingSamples}/${entry.input.samples}, audio ${percent(entry.audioShare)}  ${detail}`);
  }
  const labelFor = new Map(matchLabels(cases, labels).labeled.map(({ case: reviewCase, label }) => [reviewCase.id, label]));
  lines.push("", `Cases (${cases.length})`);
  cases.forEach((reviewCase, index) => {
    const window = `${formatMinute(reviewCase.startMinute)} ${formatMinute(reviewCase.endMinute)}`;
    const label = labelFor.get(reviewCase.id);
    lines.push(
      `#${index + 1} ${reviewCase.kind} ${window} (${duration(reviewCase.dwellSec)})  ${reviewCase.appBefore ?? "start"} -> [${reviewCase.apps.join(" | ")}] -> ${reviewCase.appAfter ?? "end"}`,
      `   input: ${inputLine(reviewCase.input)}. Audio ${percent(reviewCase.audioShare)}. Webcam present ${reviewCase.presentMinutes ?? "?"}/${reviewCase.endMinute - reviewCase.startMinute} min.`,
    );
    if (reviewCase.urls.length) lines.push(`   urls: ${listed(reviewCase.urls)}`);
    if (reviewCase.titles.length) lines.push(`   titles: ${listed(reviewCase.titles)}`);
    if (reviewCase.searchQueries.length) lines.push(`   searches: ${listed(reviewCase.searchQueries)}`);
    for (const video of reviewCase.videos) {
      const kind = video.kind ? `${video.kind} (${video.kindSource === "owner" ? "yours" : video.kindSource === "url" ? "YouTube Music" : "model"})` : "untagged";
      lines.push(`   video ${video.id}: ${kind} ${JSON.stringify(video.title ?? "(no title yet)")}${video.channel ? ` by ${video.channel}` : ""}`);
    }
    if (reviewCase.videos.length) lines.push(`   kind: bun scripts/activity-cases.ts kind ${reviewCase.videos[0].id} <${YOUTUBE_KINDS.join("|")}>`);
    for (const repo of reviewCase.repos) {
      lines.push(`   repo: ${repo.repo} (${repo.branch}) ${repo.pulses} pulses, ${repo.dirtyFiles} dirty files, +${repo.insertions} -${repo.deletions}`);
    }
    lines.push(label
      ? `   labeled ${label.label} (${formatMinute(label.start_minute)}-${formatMinute(label.end_minute)})${label.note ? `: ${label.note}` : ""}`
      : `   label: bun scripts/activity-cases.ts label ${day} ${window} <label>`);
  });
  return lines.join("\n");
}

const ratioText = (value: number | null, part: number, whole: number) => (value === null ? "n/a" : `${percent(value)} (${part}/${whole})`);

export function renderKindEval(report: KindEval): string {
  const lines = [
    "",
    `YouTube kinds: ${report.corrected} set by you, ${report.compared} of them also tagged by the model, ${report.agreed} agree (${report.accuracy === null ? "n/a" : percent(report.accuracy)}).`,
  ];
  for (const confusion of report.confusions) lines.push(`  you said ${confusion.owner}, model said ${confusion.model}: ${confusion.count}`);
  return lines.join("\n");
}

export function renderEval(labelCount: number, report: EvalReport): string {
  const lines = [
    `${labelCount} labels, ${report.labeledCases} labeled cases, ${report.unmatchedLabels.length} labels overlapping no case.`,
    `First matching rule per case: ${report.correct} correct, ${report.wrong} wrong, ${report.noRule} with no rule.`,
    "",
    "Rules, each scored alone:",
  ];
  for (const rule of report.rules) {
    lines.push(`  ${rule.rule} -> ${rule.predicts}: fired ${rule.fired}, precision ${ratioText(rule.precision, rule.truePositives, rule.fired)}, recall ${ratioText(rule.recall, rule.truePositives, rule.truePositives + rule.falseNegatives)}`);
    for (const miss of rule.mismatches) lines.push(`    ${miss.miss} ${miss.caseId} (labeled ${miss.expected})`);
  }
  const verdictLine = (verdict: EvalReport["verdicts"][number]) =>
    `  ${verdict.verdict.padEnd(7)} ${verdict.day} ${formatMinute(verdict.startMinute)}-${formatMinute(verdict.endMinute)} ${verdict.kind} ${verdict.caseId}: labeled ${verdict.expected}, predicted ${verdict.predicted ?? "nothing"}${verdict.rule ? ` (${verdict.rule})` : ""}`;
  const wrong = report.verdicts.filter((verdict) => verdict.verdict === "wrong");
  lines.push("", `Wrong predictions (${wrong.length}):`, ...wrong.map(verdictLine));
  lines.push("", `Per-case verdicts (${report.verdicts.length}):`, ...report.verdicts.map(verdictLine));
  for (const label of report.unmatchedLabels) {
    lines.push(`  no case  ${label.day} ${formatMinute(label.start_minute)}-${formatMinute(label.end_minute)} labeled ${label.label}`);
  }
  return lines.join("\n");
}

function presenceSource(values: { "presence-dir"?: string; "presence-origin"?: string; "no-presence"?: boolean }, env: Readonly<Record<string, string | undefined>>): PresenceSource | null {
  if (values["no-presence"]) return null;
  if (values["presence-dir"]) return { dir: values["presence-dir"] };
  const token = appToken(env);
  if (!token) return null;
  return { origin: (values["presence-origin"] ?? env.TALLY_BASE_URL ?? DEFAULT_ORIGIN).replace(/\/$/, ""), token };
}

/** Runs one command and returns what it prints. Throws `UsageError` for bad input. */
export async function runActivityCases(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env, now = new Date()): Promise<string> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      "presence-dir": { type: "string" },
      "presence-origin": { type: "string" },
      "no-presence": { type: "boolean" },
      bottleneck: { type: "string" },
      note: { type: "string" },
      redact: { type: "boolean" },
    },
  });
  const [command, ...rest] = positionals;
  const arity: Record<string, number> = { inspect: 1, label: 4, kind: 2, export: 1, eval: 0 };
  if (!command || !(command in arity) || rest.length !== arity[command]) throw new UsageError(USAGE);
  const dbPath = values.db ?? activityPaths().db;

  if (command === "label") {
    const [day, from, to, label] = rest;
    const row = parseLabel({ day, from, to, label, bottleneck: values.bottleneck, note: values.note }, now);
    saveLabel(dbPath, row);
    return `Saved ${row.label} for ${day} ${from}-${to} (${row.id}).`;
  }
  if (command === "kind") {
    const [video, kind] = rest;
    const saved = saveKind(dbPath, video, kind, now);
    return `Saved ${saved.kind} for video ${saved.id}.`;
  }

  const source = presenceSource(values, env);
  const db = openReadOnly(dbPath);
  try {
    if (command === "inspect") {
      const [day] = rest;
      if (!isValidDayKey(day)) throw new UsageError(`Bad day ${day}. Use YYYY-MM-DD.`);
      const rows = readDay(db, day);
      const presence = await loadPresence(day, source);
      const cases = extractReviewCases({ day, ...rows, presence: presence.frames, videos: readVideos(db) });
      return renderInspect(day, rows, presence, cases, readLabels(db));
    }
    const labels = readLabels(db);
    const cases = await casesForDays(db, [...new Set(labels.map((label) => label.day))], source);
    if (command === "export") {
      const [out] = rest;
      const document = buildExport(labels, cases, values.redact ?? false, now);
      writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
      const caseCount = document.labels.reduce((sum, label) => sum + label.cases.length, 0);
      return `Wrote ${document.labels.length} labels and ${caseCount} cases to ${out}${document.redacted ? " (redacted)" : ". It holds raw URLs, titles and searches; keep it on this Mac"}.`;
    }
    const videos = db.query("SELECT owner_kind, model_kind FROM youtube_videos WHERE owner_kind IS NOT NULL").all() as Pick<YoutubeVideoRow, "owner_kind" | "model_kind">[];
    return renderEval(labels.length, evaluateRulesOnCases(cases, labels)) + renderKindEval(evaluateKindTags(videos));
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    console.log(await runActivityCases(Bun.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof TypeError && "code" in error)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
