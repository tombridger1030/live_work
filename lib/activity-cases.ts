import { searchQuery } from "@/lib/activity-browsers";
import type { BrowserVisitRow, CaseLabelRow, GitPulseRow, WindowSampleRow, YoutubeVideoRow } from "@/lib/activity-schema";
import type { DayNote, NoteTag } from "@/lib/plan";
import type { PresenceFrame } from "@/lib/plan-actuals";
import { appTimeZone, captureIntervalMinutes } from "@/lib/time";
import { videoKind, youtubeTimeline, youtubeVideo, type KindSource, type YoutubeKind } from "@/lib/youtube";

// Pulls ambiguous stretches of one day out of activity.db rows so the owner can
// label them by hand, then scores candidate rules against those labels. Every
// case is a neutral observation with its full local evidence. Nothing here
// decides what counts as work; the rules at the bottom are hypotheses to test.

export const CASE_LABELS = [
  "bottleneck_work",
  "other_work",
  "research",
  "music_switch",
  "phone_work",
  "phone_drift",
  "paper_writing",
  "drift",
  "break",
] as const;
export type CaseLabel = (typeof CASE_LABELS)[number];

export function isCaseLabel(value: string): value is CaseLabel {
  return (CASE_LABELS as readonly string[]).includes(value);
}

/** A stored label whose `label` is known to be one of `CASE_LABELS`. */
export type OwnerLabel = Omit<CaseLabelRow, "label"> & { label: CaseLabel };

/**
 * The label a tagged day note stands for. A note can't say whether work was the
 * bottleneck, so `work` is `other_work`, and `phone` is `phone_drift` because
 * phone work the owner meant as work gets the `work` tag. Untagged notes are
 * not labels.
 */
export const NOTE_TAG_LABELS: Record<NoteTag, CaseLabel> = {
  work: "other_work",
  research: "research",
  paper: "paper_writing",
  phone: "phone_drift",
  break: "break",
  drift: "drift",
};

/** Labels mirrored from day notes have ids `note:<note id>`, apart from the CLI's `<day>/<from>-<to>`. */
export const NOTE_LABEL_PREFIX = "note:";

/** The case label row a day note becomes, or null for an untagged note. Newer edits win ties in `matchLabels`. */
export function noteLabelRow(note: DayNote): CaseLabelRow | null {
  if (!note.tag) return null;
  return {
    id: `${NOTE_LABEL_PREFIX}${note.id}`,
    day: note.day,
    start_minute: note.startMinute,
    end_minute: note.endMinute,
    label: NOTE_TAG_LABELS[note.tag],
    bottleneck_match: null,
    note: note.text,
    created_at: new Date(note.updatedAt).toISOString(),
  };
}

export const CASE_KINDS = ["youtube", "x", "at_desk_off_mac", "multi_repo", "low_input"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

export type InputTotals = {
  samples: number;
  /** Samples with a key press: `keys_count > 0`, or key idle under one sample when counts are unknown. */
  typingSamples: number;
  /** Sums over the samples that carried counts. Null when none did (no Input Monitoring). */
  keys: number | null;
  backspaces: number | null;
  clicks: number | null;
  scrolls: number | null;
};

export type RepoActivity = {
  repo: string;
  branch: string;
  pulses: number;
  dirtyFiles: number;
  insertions: number;
  deletions: number;
};

/** A YouTube video a case showed or played, as youtube_videos knows it. */
export type CaseVideo = {
  /** Null in a redacted case. */
  id: string | null;
  title: string | null;
  channel: string | null;
  kind: YoutubeKind | null;
  kindSource: KindSource | null;
};

export type ReviewCase = {
  /** `<kind>@<start>`, stable across runs over the same rows. */
  id: string;
  kind: CaseKind;
  day: string;
  start: string;
  end: string;
  /** Local minutes of the day (`appTimeZone()`), end exclusive, the same scale as `case_labels`. */
  startMinute: number;
  endMinute: number;
  dwellSec: number;
  /** Foreground just before and after, as `App` or `App · host`. */
  appBefore: string | null;
  apps: string[];
  appAfter: string | null;
  input: InputTotals;
  /** Share of samples, 0 to 1, where any process was playing audio. */
  audioShare: number;
  /** Raw local evidence: exact URLs, window and page titles, search queries. */
  urls: string[];
  titles: string[];
  searchQueries: string[];
  /** Videos in front, playing behind, or visited during the case. */
  videos: CaseVideo[];
  repos: RepoActivity[];
  /** Minutes the webcam saw the owner, or null when no presence frames were available. */
  presentMinutes: number | null;
};

export type DayActivity = {
  day: string;
  /** Each list ascending by time, as `ORDER BY ts` / `ORDER BY visited_at` returns it. */
  samples: readonly WindowSampleRow[];
  visits: readonly BrowserVisitRow[];
  pulses: readonly GitPulseRow[];
  /** Webcam frames for the day, or null when they could not be fetched. Null yields no at-desk-off-Mac cases. */
  presence: readonly PresenceFrame[] | null;
  /** youtube_videos rows by video ID. A video missing here is shown untagged. */
  videos: ReadonlyMap<string, VideoFacts>;
};

export type VideoFacts = Pick<YoutubeVideoRow, "title" | "channel" | "on_music" | "model_kind" | "owner_kind">;

/** One stretch of the same app and site, for the inspect timeline. */
export type TimelineEntry = {
  start: string;
  startMinute: number;
  endMinute: number;
  dwellSec: number;
  label: string;
  title: string | null;
  url: string | null;
  input: InputTotals;
  audioShare: number;
};

/** Sites whose foreground visits become cases. `title` catches them when no URL was readable. */
const WATCHED_SITES: readonly { kind: "youtube" | "x"; host: RegExp; title: RegExp }[] = [
  { kind: "youtube", host: /(^|\.)youtube\.com$|^youtu\.be$/, title: /(^| - )YouTube( Music)?$/ },
  { kind: "x", host: /(^|\.)(x|twitter)\.com$/, title: / \/ (X|Twitter)$/ },
];
/** Foreground apps that mean nobody is using the Mac. */
const LOCKED_BUNDLES = new Set(["com.apple.loginwindow", "com.apple.ScreenSaver.Engine"]);

const SAMPLE_MS = 2_000;
/** A longer gap between samples means the collector or the Mac slept. */
const MAX_SAMPLE_GAP_MS = 30_000;
const OFF_MAC_IDLE_SEC = 120;
const OFF_MAC_MIN_MS = 3 * 60_000;
const LOW_INPUT_MIN_MS = 5 * 60_000;
const LOW_INPUT_MAX_TYPING_SHARE = 0.05;
const REPO_WINDOW_MINUTES = 30;
const MINUTES_PER_DAY = 24 * 60;

// Every zone offset is a multiple of 15 minutes, so local time advances
// linearly inside a UTC-aligned quarter hour. One Intl call per bucket keeps a
// 25,000-sample day well inside the inspect budget.
const QUARTER_HOUR_MS = 15 * 60_000;
const bucketMinute = new Map<string, number>();
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Fractional local minute of the day for an instant. */
export function localMinuteOf(ms: number, timeZone = appTimeZone()): number {
  const bucket = Math.floor(ms / QUARTER_HOUR_MS);
  const key = `${timeZone}/${bucket}`;
  let base = bucketMinute.get(key);
  if (base === undefined) {
    let format = formatters.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      formatters.set(timeZone, format);
    }
    const parts = format.formatToParts(new Date(bucket * QUARTER_HOUR_MS));
    base = Number(parts.find((part) => part.type === "hour")?.value) * 60 + Number(parts.find((part) => part.type === "minute")?.value);
    bucketMinute.set(key, base);
  }
  return base + (ms - bucket * QUARTER_HOUR_MS) / 60_000;
}

export function formatMinute(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** `HH:MM` to minutes, accepting `24:00` as the end of the day. Null when malformed. */
export function parseMinute(value: string): number | null {
  const match = /^(\d{2}):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const minute = Number(match[1]) * 60 + Number(match[2]);
  return minute <= MINUTES_PER_DAY ? minute : null;
}

type Prepared = {
  ms: number;
  /** Time this sample stands for, up to the next sample. */
  durationMs: number;
  minIdleSec: number;
  /** Start of the unbroken run of samples this one belongs to, so idle time never reaches back across a sleep. */
  awakeSinceMs: number;
  typing: boolean;
  host: string | null;
  site: "youtube" | "x" | null;
  label: string;
  row: WindowSampleRow;
};

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

function prepare(samples: readonly WindowSampleRow[]): Prepared[] {
  const hosts = new Map<string, string | null>();
  let awakeSinceMs = -Infinity;
  let previousMs = -Infinity;
  return samples.map((row, index) => {
    const ms = Date.parse(row.ts);
    if (ms - previousMs > MAX_SAMPLE_GAP_MS) awakeSinceMs = ms;
    previousMs = ms;
    const next = samples[index + 1];
    const gap = next ? Date.parse(next.ts) - ms : Infinity;
    let host: string | null = null;
    if (row.browser_url) {
      if (!hosts.has(row.browser_url)) hosts.set(row.browser_url, hostOf(row.browser_url));
      host = hosts.get(row.browser_url) ?? null;
    }
    const site = WATCHED_SITES.find((candidate) =>
      host ? candidate.host.test(host) : row.window_title !== null && candidate.title.test(row.window_title))?.kind ?? null;
    const app = row.app_name ?? row.app_bundle_id ?? "(no app)";
    return {
      ms,
      durationMs: gap <= MAX_SAMPLE_GAP_MS ? gap : SAMPLE_MS,
      minIdleSec: Math.min(row.key_idle_sec, row.mouse_idle_sec, row.scroll_idle_sec),
      awakeSinceMs,
      typing: row.keys_count !== null ? row.keys_count > 0 : row.key_idle_sec < SAMPLE_MS / 1000,
      host,
      site,
      label: host ? `${app} · ${host}` : app,
      row,
    };
  });
}

/** A run of samples `[from, to)` in the same app and site with no sleep gap inside. */
type Segment = { from: number; to: number; startMs: number; endMs: number };

function segmentsOf(prepared: readonly Prepared[]): Segment[] {
  const segments: Segment[] = [];
  prepared.forEach((sample, index) => {
    const previous = prepared[index - 1];
    const current = segments.at(-1);
    const continues = current && previous && previous.label === sample.label
      && previous.row.app_bundle_id === sample.row.app_bundle_id && sample.ms - previous.ms <= MAX_SAMPLE_GAP_MS;
    if (continues) {
      current.to = index + 1;
      current.endMs = sample.ms + sample.durationMs;
    } else {
      segments.push({ from: index, to: index + 1, startMs: sample.ms, endMs: sample.ms + sample.durationMs });
    }
  });
  return segments;
}

function inputTotals(prepared: readonly Prepared[], from: number, to: number): InputTotals {
  const totals: InputTotals = { samples: to - from, typingSamples: 0, keys: null, backspaces: null, clicks: null, scrolls: null };
  for (let index = from; index < to; index += 1) {
    const { row, typing } = prepared[index];
    if (typing) totals.typingSamples += 1;
    if (row.keys_count === null) continue;
    totals.keys = (totals.keys ?? 0) + row.keys_count;
    totals.backspaces = (totals.backspaces ?? 0) + (row.backspaces_count ?? 0);
    totals.clicks = (totals.clicks ?? 0) + (row.clicks_count ?? 0);
    totals.scrolls = (totals.scrolls ?? 0) + (row.scrolls_count ?? 0);
  }
  return totals;
}

function audioShare(prepared: readonly Prepared[], from: number, to: number): number {
  let playing = 0;
  for (let index = from; index < to; index += 1) playing += prepared[index].row.audio_playing;
  return to > from ? playing / (to - from) : 0;
}

/** First index whose time is at or after `ms`. */
function lowerBound<T>(items: readonly T[], ms: number, timeOf: (item: T) => number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (timeOf(items[middle]) < ms) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Each minute of the day: true present, false away, null no frame. A frame stands for one capture interval. */
function presenceByMinute(frames: readonly PresenceFrame[] | null): (boolean | null)[] | null {
  if (!frames) return null;
  const minutes = new Array<boolean | null>(MINUTES_PER_DAY).fill(null);
  for (const frame of [...frames].sort((left, right) => left.minute - right.minute)) {
    for (let minute = frame.minute; minute < Math.min(frame.minute + captureIntervalMinutes, MINUTES_PER_DAY); minute += 1) {
      minutes[minute] = frame.present;
    }
  }
  return minutes;
}

type MinuteSpan = { startMinute: number; endMinute: number };
/** A case before its evidence is gathered: samples `[from, to)` and the time it spans. */
type Window = { kind: CaseKind; from: number; to: number; startMs: number; endMs: number; minutes?: MinuteSpan };

class DayIndex {
  readonly prepared: Prepared[];
  readonly segments: Segment[];
  readonly presence: (boolean | null)[] | null;
  /** The video each sample shows in front or plays behind, or null. */
  readonly sampleVideo: (string | null)[];
  private readonly visitMs: number[];
  private readonly pulseMs: number[];

  constructor(readonly input: DayActivity, readonly timeZone: string) {
    this.prepared = prepare(input.samples);
    this.segments = segmentsOf(this.prepared);
    this.presence = presenceByMinute(input.presence);
    const { front, moments } = youtubeTimeline(input.samples, input.visits);
    this.sampleVideo = moments.map((moment, index) => moment?.videoId ?? front[index]?.id ?? null);
    this.visitMs = input.visits.map((visit) => Date.parse(visit.visited_at));
    this.pulseMs = input.pulses.map((pulse) => Date.parse(pulse.ts));
  }

  minute(ms: number): number {
    return localMinuteOf(ms, this.timeZone);
  }

  sampleIndexAt(ms: number): number {
    return lowerBound(this.prepared, ms, (sample) => sample.ms);
  }

  toCase(window: Window): ReviewCase {
    const { prepared, input } = this;
    const { kind, from, to, startMs, endMs } = window;
    const { startMinute, endMinute } = window.minutes ?? minuteSpan(startMs, endMs, this.timeZone);
    const urls = new Set<string>();
    const titles = new Set<string>();
    const queries = new Set<string>();
    const apps = new Set<string>();
    const videoIds = new Set<string>();
    for (let index = from; index < to; index += 1) {
      const { row, label } = prepared[index];
      apps.add(label);
      const videoId = this.sampleVideo[index];
      if (videoId) videoIds.add(videoId);
      if (row.browser_url && !urls.has(row.browser_url)) {
        urls.add(row.browser_url);
        let query: string | null = null;
        try {
          query = searchQuery(new URL(row.browser_url));
        } catch {
          query = null;
        }
        if (query) queries.add(query);
      }
      if (row.window_title) titles.add(row.window_title);
    }
    for (let index = lowerBound(this.visitMs, startMs, (ms) => ms); index < input.visits.length && this.visitMs[index] < endMs; index += 1) {
      const visit = input.visits[index];
      urls.add(visit.url);
      const video = youtubeVideo(visit.url);
      if (video) videoIds.add(video.id);
      if (visit.title) titles.add(visit.title);
      if (visit.search_query) queries.add(visit.search_query);
    }
    const repos = new Map<string, RepoActivity>();
    for (let index = lowerBound(this.pulseMs, startMs, (ms) => ms); index < input.pulses.length && this.pulseMs[index] < endMs; index += 1) {
      const pulse = input.pulses[index];
      const seen = repos.get(pulse.repo_name);
      repos.set(pulse.repo_name, {
        repo: pulse.repo_name,
        branch: pulse.branch,
        pulses: (seen?.pulses ?? 0) + 1,
        dirtyFiles: pulse.dirty_files,
        insertions: pulse.insertions,
        deletions: pulse.deletions,
      });
    }
    let presentMinutes: number | null = null;
    if (this.presence) {
      presentMinutes = 0;
      for (let minute = startMinute; minute < endMinute; minute += 1) if (this.presence[minute]) presentMinutes += 1;
    }
    const start = new Date(startMs).toISOString();
    return {
      id: `${kind}@${start}`,
      kind,
      day: input.day,
      start,
      end: new Date(endMs).toISOString(),
      startMinute,
      endMinute,
      dwellSec: Math.round((endMs - startMs) / 1000),
      appBefore: from > 0 ? prepared[from - 1].label : null,
      apps: [...apps],
      appAfter: to < prepared.length ? prepared[to].label : null,
      input: inputTotals(prepared, from, to),
      audioShare: audioShare(prepared, from, to),
      urls: [...urls],
      titles: [...titles],
      searchQueries: [...queries],
      videos: [...videoIds].map((id) => caseVideo(id, input.videos.get(id))),
      repos: [...repos.values()].sort((left, right) => left.repo.localeCompare(right.repo)),
      presentMinutes,
    };
  }
}

function caseVideo(id: string, facts: VideoFacts | undefined): CaseVideo {
  const kind = facts ? videoKind(facts) : null;
  return { id, title: facts?.title ?? null, channel: facts?.channel ?? null, kind: kind?.kind ?? null, kindSource: kind?.source ?? null };
}

/**
 * Whole local minutes covering `[startMs, endMs)`, at least one. Counted
 * forward from the start, so a stretch ending a second past midnight still
 * ends at 24:00 rather than wrapping to 00:01.
 */
function minuteSpan(startMs: number, endMs: number, timeZone: string): MinuteSpan {
  const start = localMinuteOf(startMs, timeZone);
  const startMinute = Math.floor(start);
  const endMinute = Math.min(MINUTES_PER_DAY, Math.max(startMinute + 1, Math.ceil(start + (endMs - startMs) / 60_000)));
  return { startMinute, endMinute };
}

/** Foreground stretches on YouTube or X, at any length: a 20-second music switch is the point. */
function siteWindows(index: DayIndex): Window[] {
  return index.segments.flatMap((segment) => {
    const site = index.prepared[segment.from].site;
    return site ? [{ kind: site, ...segment }] : [];
  });
}

/**
 * Stretches of at least 3 minutes with no key, mouse or scroll input for 2
 * minutes while the webcam sees the owner. The stretch starts at the last
 * input, so it covers the whole time away from the keyboard.
 */
function offMacWindows(index: DayIndex): Window[] {
  const { prepared, presence } = index;
  if (!presence) return [];
  const windows: Window[] = [];
  let from = -1;
  const close = (to: number) => {
    const first = prepared[from];
    const last = prepared[to - 1];
    const startMs = Math.max(first.ms - first.minIdleSec * 1000, first.awakeSinceMs);
    const endMs = last.ms + last.durationMs;
    if (endMs - startMs >= OFF_MAC_MIN_MS) windows.push({ kind: "at_desk_off_mac", from, to, startMs, endMs });
    from = -1;
  };
  prepared.forEach((sample, at) => {
    const offMac = sample.minIdleSec >= OFF_MAC_IDLE_SEC && presence[Math.floor(index.minute(sample.ms))] === true;
    const joins = from >= 0 && sample.ms - prepared[at - 1].ms <= MAX_SAMPLE_GAP_MS;
    if (from >= 0 && (!offMac || !joins)) close(at);
    if (offMac && from < 0) from = at;
  });
  if (from >= 0) close(prepared.length);
  return windows;
}

/** Clock-aligned half hours in which two or more repos changed. Pulses land on the ingest cadence, not the edit. */
function multiRepoWindows(index: DayIndex): Window[] {
  const byWindow = new Map<number, { firstMs: number; repos: Set<string> }>();
  index.input.pulses.forEach((pulse) => {
    const ms = Date.parse(pulse.ts);
    const slot = Math.floor(index.minute(ms) / REPO_WINDOW_MINUTES);
    const entry = byWindow.get(slot) ?? { firstMs: ms, repos: new Set<string>() };
    entry.repos.add(pulse.repo_name);
    byWindow.set(slot, entry);
  });
  return [...byWindow].flatMap(([slot, { firstMs, repos }]) => {
    if (repos.size < 2) return [];
    const startMinute = slot * REPO_WINDOW_MINUTES;
    const startMs = Math.round(firstMs - (index.minute(firstMs) - startMinute) * 60_000);
    const endMs = startMs + REPO_WINDOW_MINUTES * 60_000;
    return [{
      kind: "multi_repo" as const,
      from: index.sampleIndexAt(startMs),
      to: index.sampleIndexAt(endMs),
      startMs,
      endMs,
      minutes: { startMinute, endMinute: startMinute + REPO_WINDOW_MINUTES },
    }];
  });
}

/** Five minutes or more in one app and site, off YouTube and X, with almost no typing. */
function lowInputWindows(index: DayIndex): Window[] {
  return index.segments.flatMap((segment) => {
    const first = index.prepared[segment.from];
    if (first.site || first.row.app_bundle_id === null || LOCKED_BUNDLES.has(first.row.app_bundle_id)) return [];
    if (segment.endMs - segment.startMs < LOW_INPUT_MIN_MS) return [];
    const { typingSamples, samples } = inputTotals(index.prepared, segment.from, segment.to);
    return typingSamples / samples <= LOW_INPUT_MAX_TYPING_SHARE ? [{ kind: "low_input" as const, ...segment }] : [];
  });
}

const CASE_FINDERS: readonly ((index: DayIndex) => Window[])[] = [siteWindows, offMacWindows, multiRepoWindows, lowInputWindows];

/** Every ambiguous stretch of one day with its local evidence, ascending by start. */
export function extractReviewCases(input: DayActivity, timeZone = appTimeZone()): ReviewCase[] {
  const index = new DayIndex(input, timeZone);
  return CASE_FINDERS.flatMap((find) => find(index))
    .sort((left, right) => left.startMs - right.startMs || CASE_KINDS.indexOf(left.kind) - CASE_KINDS.indexOf(right.kind))
    .map((window) => index.toCase(window));
}

/** The day's foreground stretches, in order, for reading alongside the cases. */
export function foregroundTimeline(samples: readonly WindowSampleRow[], timeZone = appTimeZone()): TimelineEntry[] {
  const prepared = prepare(samples);
  return segmentsOf(prepared).map(({ from, to, startMs, endMs }) => {
    const first = prepared[from];
    return {
      start: new Date(startMs).toISOString(),
      ...minuteSpan(startMs, endMs, timeZone),
      dwellSec: Math.round((endMs - startMs) / 1000),
      label: first.label,
      title: first.row.window_title,
      url: first.row.browser_url,
      input: inputTotals(prepared, from, to),
      audioShare: audioShare(prepared, from, to),
    };
  });
}

function overlap(left: { startMinute: number; endMinute: number }, right: { start_minute: number; end_minute: number }): number {
  return Math.max(0, Math.min(left.endMinute, right.end_minute) - Math.max(left.startMinute, right.start_minute));
}

export type LabeledCase = { case: ReviewCase; label: OwnerLabel };

/**
 * Gives each case the label that overlaps it most, among labels covering at
 * least half of the case, so a one-minute label on a music switch does not
 * also label the half-hour multi-repo case around it. On a tie the narrower
 * label wins, so that same label beats a whole-morning one, and then the newer
 * one. Labels that end up on no case are returned too.
 */
export function matchLabels(cases: readonly ReviewCase[], labels: readonly OwnerLabel[]): { labeled: LabeledCase[]; unmatched: OwnerLabel[] } {
  const used = new Set<string>();
  const labeled = cases.flatMap((reviewCase) => {
    let best: OwnerLabel | null = null;
    let bestOverlap = 0;
    for (const label of labels) {
      if (label.day !== reviewCase.day) continue;
      const shared = overlap(reviewCase, label);
      if (shared === 0 || shared * 2 < reviewCase.endMinute - reviewCase.startMinute) continue;
      const better = !best || shared > bestOverlap || (shared === bestOverlap && (
        label.end_minute - label.start_minute < best.end_minute - best.start_minute
        || (label.end_minute - label.start_minute === best.end_minute - best.start_minute && label.created_at > best.created_at)));
      if (better) {
        best = label;
        bestOverlap = shared;
      }
    }
    if (!best) return [];
    used.add(best.id);
    return [{ case: reviewCase, label: best }];
  });
  return { labeled, unmatched: labels.filter((label) => !used.has(label.id)) };
}

/** A hypothesis to test against the owner's labels, never a score input. */
export type CandidateRule = {
  id: string;
  predicts: CaseLabel;
  description: string;
  matches: (reviewCase: ReviewCase) => boolean;
};

/**
 * Starting hypotheses, tried in order; the first that matches is the
 * prediction. Edit this list and rerun `eval` to see what each change costs.
 */
export const CANDIDATE_RULES: readonly CandidateRule[] = [
  {
    id: "short-youtube-with-audio",
    predicts: "music_switch",
    description: "YouTube in front for 90 s or less while audio plays, then back to the app before it",
    matches: (c) => c.kind === "youtube" && c.dwellSec <= 90 && c.audioShare >= 0.5 && c.appBefore !== null && c.appBefore === c.appAfter,
  },
  {
    id: "x-search",
    predicts: "research",
    description: "X visit that ran a search",
    matches: (c) => c.kind === "x" && c.searchQueries.length > 0,
  },
  {
    id: "x-long-no-typing",
    predicts: "drift",
    description: "X in front for 5 minutes or more with no typing",
    matches: (c) => c.kind === "x" && c.dwellSec >= 300 && c.input.typingSamples === 0,
  },
  {
    id: "off-mac-silent",
    predicts: "paper_writing",
    description: "At the desk, off the Mac, with no audio playing",
    matches: (c) => c.kind === "at_desk_off_mac" && c.audioShare < 0.5,
  },
  {
    id: "off-mac-with-audio",
    predicts: "phone_drift",
    description: "At the desk, off the Mac, with audio playing",
    matches: (c) => c.kind === "at_desk_off_mac" && c.audioShare >= 0.5,
  },
  {
    id: "multi-repo",
    predicts: "other_work",
    description: "Two or more repos changed in one half hour",
    matches: (c) => c.kind === "multi_repo",
  },
];

export type RuleMismatch = { caseId: string; expected: CaseLabel; miss: "false_positive" | "false_negative" };

export type RuleScore = {
  rule: string;
  predicts: CaseLabel;
  fired: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  /** Null when the rule never fired. */
  precision: number | null;
  /** Null when no labeled case carries the rule's label. */
  recall: number | null;
  mismatches: RuleMismatch[];
};

export type CaseVerdict = {
  caseId: string;
  kind: CaseKind;
  day: string;
  startMinute: number;
  endMinute: number;
  expected: CaseLabel;
  predicted: CaseLabel | null;
  rule: string | null;
  verdict: "correct" | "wrong" | "no_rule";
};

export type EvalReport = {
  labeledCases: number;
  unmatchedLabels: OwnerLabel[];
  correct: number;
  wrong: number;
  noRule: number;
  rules: RuleScore[];
  verdicts: CaseVerdict[];
};

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

/** Scores each rule alone (precision, recall) and the ordered list as one classifier (per-case verdicts). */
export function evaluateRulesOnCases(cases: readonly ReviewCase[], labels: readonly OwnerLabel[], rules: readonly CandidateRule[] = CANDIDATE_RULES): EvalReport {
  const { labeled, unmatched } = matchLabels(cases, labels);
  const rulesScored = rules.map((rule): RuleScore => {
    const mismatches: RuleMismatch[] = [];
    let truePositives = 0;
    let fired = 0;
    for (const { case: reviewCase, label } of labeled) {
      const matches = rule.matches(reviewCase);
      const expected = label.label;
      if (matches) fired += 1;
      if (matches && expected === rule.predicts) truePositives += 1;
      else if (matches) mismatches.push({ caseId: reviewCase.id, expected, miss: "false_positive" });
      else if (expected === rule.predicts) mismatches.push({ caseId: reviewCase.id, expected, miss: "false_negative" });
    }
    const falsePositives = fired - truePositives;
    const falseNegatives = mismatches.length - falsePositives;
    return {
      rule: rule.id,
      predicts: rule.predicts,
      fired,
      truePositives,
      falsePositives,
      falseNegatives,
      precision: ratio(truePositives, fired),
      recall: ratio(truePositives, truePositives + falseNegatives),
      mismatches,
    };
  });
  const verdicts = labeled.map(({ case: reviewCase, label }): CaseVerdict => {
    const rule = rules.find((candidate) => candidate.matches(reviewCase)) ?? null;
    return {
      caseId: reviewCase.id,
      kind: reviewCase.kind,
      day: reviewCase.day,
      startMinute: reviewCase.startMinute,
      endMinute: reviewCase.endMinute,
      expected: label.label,
      predicted: rule?.predicts ?? null,
      rule: rule?.id ?? null,
      verdict: !rule ? "no_rule" : rule.predicts === label.label ? "correct" : "wrong",
    };
  });
  const tally = (verdict: CaseVerdict["verdict"]) => verdicts.filter((entry) => entry.verdict === verdict).length;
  return {
    labeledCases: labeled.length,
    unmatchedLabels: unmatched,
    correct: tally("correct"),
    wrong: tally("wrong"),
    noRule: tally("no_rule"),
    rules: rulesScored,
    verdicts,
  };
}

/** Drops the query string and fragment, keeping scheme, host and path. */
export function stripQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

/** A case safe for an agent to read: URLs without query strings, no titles or search queries, and videos as kinds only. */
export function redactCase(reviewCase: ReviewCase): ReviewCase {
  return {
    ...reviewCase,
    urls: [...new Set(reviewCase.urls.map(stripQuery))],
    titles: [],
    searchQueries: [],
    videos: reviewCase.videos.map((video) => ({ ...video, id: null, title: null, channel: null })),
  };
}
