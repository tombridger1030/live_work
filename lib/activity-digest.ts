import { z } from "zod";
import type { BrowserName, BrowserVisitRow, GitPulseRow, WindowSampleRow } from "@/lib/activity-schema";
import { formatClock, localMinutes } from "@/lib/plan";
import { presentMinutes, type PresenceFrame } from "@/lib/plan-actuals";
import { attributeYoutube, type AttributionVisit, type YoutubeKind } from "@/lib/youtube";

// The privacy-safe daily summary of activity.db that leaves the Mac. Everything
// here is a neutral observation: apps, hostnames, repos, rhythm and idle spans
// at the desk, and YouTube minutes by kind. Raw URLs, titles, channels, video
// IDs, queries and paths stay local, and no rule here calls any of it good or
// bad. Pure: the caller reads the rows.

export const MAX_DIGEST_BYTES = 16 * 1024;
const TOP = 8;
const MAX_REPOS = 12;
const MAX_SPANS = 24;
const MAX_PATTERNS = 12;
const MAX_PATTERN_TIMES = 12;
/** A sample stands for the time until the next one, up to this. A longer gap means the collector wasn't sampling. */
const MAX_SAMPLE_SECONDS = 10;
const LAST_SAMPLE_SECONDS = 2;
/** Input this recent means the owner was using the Mac during the sample. */
const ACTIVE_INPUT_SECONDS = 10;
/** No keyboard, mouse or scroll input for this long and the Mac is idle. */
const IDLE_SECONDS = 120;
const MIN_OFF_MAC_MINUTES = 3;
const SHORT_SWITCH_SECONDS = 90;
const FEED_SECONDS = 5 * 60;
const QUARTER_HOUR_MS = 15 * 60_000;

const BROWSER_BUNDLES: Record<string, BrowserName> = {
  "at.studio.AsideBrowser": "aside",
  "com.ardia.browser": "ardia",
  "com.google.Chrome": "chrome",
  "com.apple.Safari": "safari",
};
/** Where a short visit while audio plays is a music switch worth a look. */
const AUDIO_SOURCE = /(^|\.)(youtube|spotify)\.com$/;
const AUDIO_APPS = new Set(["com.spotify.client"]);
/** Feeds that can hold the foreground for a long time with no typing. */
const FEEDS: { domain: RegExp; path: RegExp }[] = [
  { domain: /^(x|twitter)\.com$/, path: /^\/home/ },
  { domain: /(^|\.)youtube\.com$/, path: /^\// },
];

export type DigestSample = Pick<
  WindowSampleRow,
  "ts" | "app_bundle_id" | "app_name" | "browser_url" | "window_title" | "key_idle_sec" | "mouse_idle_sec" | "scroll_idle_sec" | "audio_playing" | "keys_count" | "redacted"
>;
/** Web (http or https) visits only. */
export type DigestVisit = Pick<BrowserVisitRow, "browser" | "visited_at" | "domain" | "path" | "search_query">;
export type DigestPulse = Pick<GitPulseRow, "ts" | "repo_name" | "branch" | "dirty_files">;

export type ActivityDigestInput = {
  day: string;
  generatedAt: string;
  timeZone: string;
  /** The day's samples, ascending by `ts`. */
  samples: readonly DigestSample[];
  /** The day's web visits, ascending by `visited_at`. */
  visits: readonly DigestVisit[];
  /** The day's git pulses, ascending by `ts`. */
  pulses: readonly DigestPulse[];
  /** Repos with a pulse before this day. A repo's first pulse ever is its baseline, not a change. */
  reposSeenBefore: ReadonlySet<string>;
  /** The webcam's check-ins for the day, or null when they couldn't be read. */
  presence: readonly PresenceFrame[] | null;
  /** YouTube visits from shortly before the day through its end, ascending, for telling which video played. */
  youtubeVisits: readonly AttributionVisit[];
  /** Each tagged video's kind. */
  videoKinds: ReadonlyMap<string, YoutubeKind>;
};

const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\//i;
const label = (max: number) => z.string().min(1).max(max).refine((value) => !URL_LIKE.test(value), "Raw URLs never leave the Mac");
const hostname = z.string().max(253).regex(/^[a-z0-9.-]+(:\d{1,5})?$/, "Hostnames only");
const minutes = z.number().finite().nonnegative().max(1440);
const minuteOfDay = z.number().int().min(0).max(1440);
const count = z.number().int().nonnegative();

export const PATTERN_KINDS = ["short_audio_switch", "search_lookup", "feed_scroll"] as const;

export type YoutubeBucket = YoutubeKind | "untagged";
const kindMinutes = z.object({
  music: minutes,
  learning: minutes,
  work: minutes,
  entertainment: minutes,
  other: minutes,
  untagged: minutes,
} satisfies Record<YoutubeBucket, typeof minutes>).strict();
export type KindMinutes = z.infer<typeof kindMinutes>;

export const dayActivityDigestSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  generatedAt: z.string().datetime(),
  trackedMinutes: minutes,
  /** Top apps by foreground time. `activeInputMinutes` is the part with keyboard, mouse or scroll input. */
  foregroundByApp: z.array(z.object({ app: label(80), minutes, activeInputMinutes: minutes }).strict()).max(TOP),
  /** Top hostnames by foreground time, then by visits. */
  foregroundByDomain: z.array(z.object({ domain: hostname, minutes, visits: count, searchQueriesCount: count }).strict()).max(TOP),
  /** Repos that changed. `changedFiles` is the most uncommitted files seen that day. */
  gitReposTouched: z.array(z.object({ repo: label(100), branch: label(120), pulseCount: count, changedFiles: count }).strict()).max(MAX_REPOS),
  presenceAvailable: z.boolean(),
  /** The webcam saw the owner while the Mac had no input for at least two minutes. Local minutes of the day. */
  offMacAtDeskSpans: z.array(z.object({ start: minuteOfDay, end: minuteOfDay, audioPlaying: z.boolean() }).strict()).max(MAX_SPANS),
  notablePatterns: z.array(z.object({
    kind: z.enum(PATTERN_KINDS),
    source: label(80),
    count,
    minutes,
    /** Local minutes of the day each one started, the first few only. */
    at: z.array(minuteOfDay).max(MAX_PATTERN_TIMES),
  }).strict()).max(MAX_PATTERNS),
  fragmentation: z.object({ switchesPerHour: z.number().finite().nonnegative(), medianStretchMinutes: minutes, longestStretchMinutes: minutes }).strict(),
  /**
   * YouTube minutes by the video's kind: watching is a video in front,
   * listening is its audio behind another app. Absent on digests from before
   * it existed.
   */
  youtube: z.object({ watching: kindMinutes, listening: kindMinutes }).strict().optional(),
}).strict();

export type DayActivityDigest = z.infer<typeof dayActivityDigestSchema>;
export type NotablePattern = DayActivityDigest["notablePatterns"][number];

/** The boundary check for a digest arriving from the Mac or storage. Throws on anything oversized, URL-bearing or off-shape. */
export function parseActivityDigest(value: unknown): DayActivityDigest {
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > MAX_DIGEST_BYTES) throw new Error("Digest is too large");
  return dayActivityDigestSchema.parse(value);
}

type Site = { domain: string; path: string };
type Moment = {
  at: number;
  /** The collector wasn't sampling just before this one (sleep, quit). */
  afterGap: boolean;
  seconds: number;
  /** Local minutes of the day, fractional. */
  minute: number;
  bundle: string | null;
  app: string;
  site: Site | null;
  idle: number;
  active: boolean;
  audio: boolean;
  keys: number | null;
  keyIdle: number;
};
type Run = { key: string; app: string; bundle: string | null; site: Site | null; first: Moment; last: Moment; seconds: number; audio: boolean; quiet: boolean };

const round1 = (value: number) => Math.round(value * 10) / 10;

function cleanLabel(value: string, max: number): string {
  const trimmed = value.trim().slice(0, max);
  return trimmed && !URL_LIKE.test(trimmed) ? trimmed : "(hidden)";
}

function cleanDomain(host: string): string | null {
  const domain = host.toLowerCase().replace(/^www\./, "");
  return hostname.safeParse(domain).success && domain ? domain : null;
}

function webSite(url: string | null): Site | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const domain = cleanDomain(parsed.host);
    return domain ? { domain, path: parsed.pathname } : null;
  } catch {
    return null;
  }
}

/** Local minutes for an instant. Zone offsets are multiples of 15 minutes, so one zone lookup per UTC quarter hour is exact. */
function minuteClock(timeZone: string): (ms: number) => number {
  const cache = new Map<number, number>();
  return (ms) => {
    const bucket = Math.floor(ms / QUARTER_HOUR_MS);
    let base = cache.get(bucket);
    if (base === undefined) {
      base = localMinutes(new Date(bucket * QUARTER_HOUR_MS), timeZone);
      cache.set(bucket, base);
    }
    return base + (ms - bucket * QUARTER_HOUR_MS) / 60_000;
  };
}

/**
 * Each sample with its duration and site. A browser sample with no URL (no
 * Accessibility grant, or a browser that doesn't expose one) takes the last
 * page that browser recorded, unless the sample is redacted.
 */
function toMoments(input: ActivityDigestInput, minuteOf: (ms: number) => number): Moment[] {
  const visitsByBrowser = new Map<BrowserName, { at: number; site: Site }[]>();
  for (const visit of input.visits) {
    const domain = cleanDomain(visit.domain);
    if (!domain) continue;
    const list = visitsByBrowser.get(visit.browser) ?? [];
    list.push({ at: Date.parse(visit.visited_at), site: { domain, path: visit.path } });
    visitsByBrowser.set(visit.browser, list);
  }
  const cursor = new Map<BrowserName, number>();
  const lastVisit = (browser: BrowserName, at: number): Site | null => {
    const list = visitsByBrowser.get(browser);
    if (!list) return null;
    let index = cursor.get(browser) ?? -1;
    while (index + 1 < list.length && list[index + 1].at <= at) index += 1;
    cursor.set(browser, index);
    return index >= 0 ? list[index].site : null;
  };

  const times = input.samples.map((sample) => Date.parse(sample.ts));
  return input.samples.map((sample, index) => {
    const at = times[index];
    const untilNext = (times[index + 1] - at) / 1000;
    const seconds = untilNext >= 0 && untilNext <= MAX_SAMPLE_SECONDS ? untilNext : LAST_SAMPLE_SECONDS;
    const browser = sample.app_bundle_id ? BROWSER_BUNDLES[sample.app_bundle_id] : undefined;
    const site = browser
      ? webSite(sample.browser_url) ?? (sample.redacted ? null : lastVisit(browser, at))
      : null;
    const idle = Math.min(sample.key_idle_sec, sample.mouse_idle_sec, sample.scroll_idle_sec);
    return {
      at,
      afterGap: index > 0 && at - times[index - 1] > MAX_SAMPLE_SECONDS * 1000,
      seconds,
      minute: minuteOf(at),
      bundle: sample.app_bundle_id,
      app: cleanLabel(sample.app_name ?? sample.app_bundle_id ?? "Unknown", 80),
      site,
      idle,
      active: idle < ACTIVE_INPUT_SECONDS,
      audio: sample.audio_playing === 1,
      keys: sample.keys_count,
      keyIdle: sample.key_idle_sec,
    };
  });
}

/** Whether the owner typed in this moment, counting since `since` (ms). Unknown counts fall back to key idle time. */
const typedSince = (moment: Moment, since: number) =>
  moment.keys === null ? moment.keyIdle < (moment.at - since) / 1000 : moment.keys > 0;

const isFeed = (site: Site | null) => Boolean(site && FEEDS.some((feed) => feed.domain.test(site.domain) && feed.path.test(site.path)));

/** Consecutive moments with the same key. A sampling gap ends a run. */
function runsBy(moments: readonly Moment[], keyOf: (moment: Moment) => string): (Run | null)[] {
  const runs: (Run | null)[] = [];
  let current: Run | null = null;
  for (const moment of moments) {
    const key = keyOf(moment);
    if (!current || moment.afterGap || current.key !== key) {
      if (current && moment.afterGap) runs.push(current, null);
      else if (current) runs.push(current);
      current = { key, app: moment.app, bundle: moment.bundle, site: moment.site, first: moment, last: moment, seconds: 0, audio: false, quiet: true };
    }
    current.last = moment;
    current.seconds += moment.seconds;
    current.audio ||= moment.audio;
    current.quiet &&= !typedSince(moment, current.first.at);
  }
  if (current) runs.push(current);
  return runs;
}

function topApps(moments: readonly Moment[]): DayActivityDigest["foregroundByApp"] {
  const byApp = new Map<string, { seconds: number; active: number }>();
  for (const moment of moments) {
    const totals = byApp.get(moment.app) ?? { seconds: 0, active: 0 };
    totals.seconds += moment.seconds;
    if (moment.active) totals.active += moment.seconds;
    byApp.set(moment.app, totals);
  }
  return [...byApp]
    .sort(([leftApp, left], [rightApp, right]) => right.seconds - left.seconds || leftApp.localeCompare(rightApp))
    .slice(0, TOP)
    .map(([app, totals]) => ({ app, minutes: round1(totals.seconds / 60), activeInputMinutes: round1(totals.active / 60) }));
}

function topDomains(moments: readonly Moment[], visits: readonly DigestVisit[]): DayActivityDigest["foregroundByDomain"] {
  const byDomain = new Map<string, { seconds: number; visits: number; searches: number }>();
  const totals = (domain: string) => {
    const found = byDomain.get(domain) ?? { seconds: 0, visits: 0, searches: 0 };
    byDomain.set(domain, found);
    return found;
  };
  for (const moment of moments) if (moment.site) totals(moment.site.domain).seconds += moment.seconds;
  for (const visit of visits) {
    const domain = cleanDomain(visit.domain);
    if (!domain) continue;
    const found = totals(domain);
    found.visits += 1;
    if (visit.search_query) found.searches += 1;
  }
  return [...byDomain]
    .sort(([leftDomain, left], [rightDomain, right]) => right.seconds - left.seconds || right.visits - left.visits || leftDomain.localeCompare(rightDomain))
    .slice(0, TOP)
    .map(([domain, found]) => ({ domain, minutes: round1(found.seconds / 60), visits: found.visits, searchQueriesCount: found.searches }));
}

function reposTouched(pulses: readonly DigestPulse[], seenBefore: ReadonlySet<string>): DayActivityDigest["gitReposTouched"] {
  const seen = new Set(seenBefore);
  const byRepo = new Map<string, { branch: string; pulseCount: number; changedFiles: number }>();
  for (const pulse of pulses) {
    const baseline = !seen.has(pulse.repo_name);
    seen.add(pulse.repo_name);
    if (baseline) continue;
    const found = byRepo.get(pulse.repo_name) ?? { branch: pulse.branch, pulseCount: 0, changedFiles: 0 };
    found.branch = pulse.branch;
    found.pulseCount += 1;
    found.changedFiles = Math.max(found.changedFiles, pulse.dirty_files);
    byRepo.set(pulse.repo_name, found);
  }
  return [...byRepo]
    .sort(([leftRepo, left], [rightRepo, right]) => right.pulseCount - left.pulseCount || leftRepo.localeCompare(rightRepo))
    .slice(0, MAX_REPOS)
    .map(([repo, found]) => ({ repo: cleanLabel(repo, 100), branch: cleanLabel(found.branch, 120), pulseCount: found.pulseCount, changedFiles: found.changedFiles }));
}

/**
 * Spans where the webcam saw the owner while the Mac had no input for two
 * minutes or more: phone, paper, a call, thinking. A span starts at the last
 * input before it, trimmed to when the camera saw the owner.
 */
function offMacSpans(moments: readonly Moment[], presence: readonly PresenceFrame[] | null): DayActivityDigest["offMacAtDeskSpans"] {
  if (!presence) return [];
  const present = presentMinutes(presence);
  const isPresent = (minute: number) => present[Math.floor(minute)] === true;
  const spans: DayActivityDigest["offMacAtDeskSpans"] = [];
  let first: Moment | null = null;
  let last: Moment | null = null;
  let audio = false;
  const close = () => {
    if (!first || !last) return;
    let start = Math.max(0, first.minute - first.idle / 60);
    while (start < Math.floor(first.minute) && !isPresent(start)) start = Math.floor(start) + 1;
    const end = Math.min(1440, last.minute + last.seconds / 60);
    if (end - start >= MIN_OFF_MAC_MINUTES) spans.push({ start: Math.round(start), end: Math.round(end), audioPlaying: audio });
    first = null;
    last = null;
    audio = false;
  };
  for (const moment of moments) {
    if (moment.afterGap) close();
    if (moment.idle >= IDLE_SECONDS && isPresent(moment.minute)) {
      first ??= moment;
      last = moment;
      audio ||= moment.audio;
    } else {
      close();
    }
  }
  close();
  return spans.slice(0, MAX_SPANS);
}

function patterns(siteRuns: readonly (Run | null)[], visits: readonly DigestVisit[], minuteOf: (ms: number) => number): NotablePattern[] {
  const found = new Map<string, NotablePattern>();
  const note = (kind: NotablePattern["kind"], source: string, seconds: number, at: number) => {
    const key = `${kind}/${source}`;
    const entry = found.get(key) ?? { kind, source, count: 0, minutes: 0, at: [] };
    entry.count += 1;
    entry.minutes = round1(entry.minutes + seconds / 60);
    if (entry.at.length < MAX_PATTERN_TIMES) entry.at.push(Math.floor(at));
    found.set(key, entry);
  };
  siteRuns.forEach((run, index) => {
    if (!run) return;
    const before = siteRuns[index - 1];
    const after = siteRuns[index + 1];
    const source = run.site ? AUDIO_SOURCE.test(run.site.domain) && run.site.domain : AUDIO_APPS.has(run.bundle ?? "") && run.app;
    if (source && run.audio && run.seconds <= SHORT_SWITCH_SECONDS && before && after && before.key === after.key) {
      note("short_audio_switch", source, run.seconds, run.first.minute);
    }
    if (isFeed(run.site) && run.quiet && run.seconds >= FEED_SECONDS && run.site) {
      note("feed_scroll", run.site.domain, run.seconds, run.first.minute);
    }
  });
  for (const visit of visits) {
    const domain = cleanDomain(visit.domain);
    if (visit.search_query && domain) note("search_lookup", domain, 0, minuteOf(Date.parse(visit.visited_at)));
  }
  return [...found.values()]
    .sort((left, right) => PATTERN_KINDS.indexOf(left.kind) - PATTERN_KINDS.indexOf(right.kind) || right.count - left.count || left.source.localeCompare(right.source))
    .slice(0, MAX_PATTERNS);
}

function fragmentation(appRuns: readonly (Run | null)[], trackedMinutes: number): DayActivityDigest["fragmentation"] {
  const stretches = appRuns.filter((run): run is Run => run !== null).map((run) => run.seconds / 60).sort((left, right) => left - right);
  let switches = 0;
  appRuns.forEach((run, index) => {
    if (run && appRuns[index - 1]) switches += 1;
  });
  const middle = stretches.length / 2;
  const median = stretches.length === 0 ? 0 : stretches.length % 2 ? stretches[Math.floor(middle)] : (stretches[middle - 1] + stretches[middle]) / 2;
  return {
    switchesPerHour: trackedMinutes > 0 ? round1(switches / (trackedMinutes / 60)) : 0,
    medianStretchMinutes: round1(median),
    longestStretchMinutes: round1(stretches.at(-1) ?? 0),
  };
}

function youtubeMinutes(input: ActivityDigestInput, moments: readonly Moment[]): NonNullable<DayActivityDigest["youtube"]> {
  const empty = (): KindMinutes => ({ music: 0, learning: 0, work: 0, entertainment: 0, other: 0, untagged: 0 });
  const seconds = { watching: empty(), listening: empty() };
  attributeYoutube(input.samples, input.youtubeVisits).forEach((moment, index) => {
    if (!moment) return;
    const kind = (moment.videoId && input.videoKinds.get(moment.videoId)) || "untagged";
    seconds[moment.mode][kind] += moments[index].seconds;
  });
  const toMinutes = (totals: KindMinutes): KindMinutes => {
    const result = empty();
    for (const kind of Object.keys(totals) as YoutubeBucket[]) result[kind] = round1(totals[kind] / 60);
    return result;
  };
  return { watching: toMinutes(seconds.watching), listening: toMinutes(seconds.listening) };
}

/** The day's digest. Deterministic for the same rows, so a retried sync writes the same document. */
export function buildActivityDigest(input: ActivityDigestInput): DayActivityDigest {
  const minuteOf = minuteClock(input.timeZone);
  const moments = toMoments(input, minuteOf);
  const trackedMinutes = round1(moments.reduce((sum, moment) => sum + moment.seconds, 0) / 60);
  // A feed page and the rest of the same site are separate runs, so typing a search doesn't hide the scrolling after it.
  const siteRuns = runsBy(moments, (moment) => `${moment.app}\0${moment.site?.domain ?? ""}\0${isFeed(moment.site)}`);
  const appRuns = runsBy(moments, (moment) => moment.app);
  return {
    day: input.day,
    generatedAt: input.generatedAt,
    trackedMinutes,
    foregroundByApp: topApps(moments),
    foregroundByDomain: topDomains(moments, input.visits),
    gitReposTouched: reposTouched(input.pulses, input.reposSeenBefore),
    presenceAvailable: input.presence !== null,
    offMacAtDeskSpans: offMacSpans(moments, input.presence),
    notablePatterns: patterns(siteRuns, input.visits, minuteOf),
    fragmentation: fragmentation(appRuns, trackedMinutes),
    youtube: youtubeMinutes(input, moments),
  };
}

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function duration(minutes: number): string {
  const whole = Math.round(minutes);
  if (whole < 1) return minutes > 0 ? "<1m" : "0m";
  return whole < 60 ? `${whole}m` : `${Math.floor(whole / 60)}h ${String(whole % 60).padStart(2, "0")}m`;
}

/**
 * One YouTube mode as a total and its kinds, most first: `music` when one kind
 * holds it all, else `entertainment 25m, learning 10m`. Null for no time.
 */
export function youtubeModeParts(totals: KindMinutes): { minutes: number; kinds: string } | null {
  const kinds = (Object.entries(totals) as [YoutubeBucket, number][])
    .filter(([, value]) => value > 0)
    .sort(([leftKind, left], [rightKind, right]) => right - left || leftKind.localeCompare(rightKind));
  if (kinds.length === 0) return null;
  return {
    minutes: round1(kinds.reduce((sum, [, value]) => sum + value, 0)),
    kinds: kinds.length === 1 ? kinds[0][0] : kinds.map(([kind, value]) => `${kind} ${duration(value)}`).join(", "),
  };
}

function youtubeModeText(totals: KindMinutes): string | null {
  const parts = youtubeModeParts(totals);
  return parts && `${duration(parts.minutes)} (${parts.kinds})`;
}

const PATTERN_WORDS: Record<NotablePattern["kind"], [one: string, many: string]> = {
  short_audio_switch: ["short switch to audio", "short switches to audio"],
  search_lookup: ["search", "searches"],
  feed_scroll: ["feed span of 5m+ with no typing", "feed spans of 5m+ with no typing"],
};

/**
 * Up to seven plain lines for the evening review prompt. Facts only, top few of
 * each, so the model grounds the owner's words without grading the day.
 */
export function activityPromptLines(digest: DayActivityDigest): string[] {
  const list = <T>(items: readonly T[], show: (item: T) => string, limit = 4) => items.slice(0, limit).map(show).join(", ");
  const sites = digest.foregroundByDomain.map((site) => {
    const facts = [site.minutes > 0 ? duration(site.minutes) : "", site.visits > 0 ? counted(site.visits, "visit") : "", site.searchQueriesCount > 0 ? counted(site.searchQueriesCount, "search", "searches") : ""].filter(Boolean);
    return `${site.domain} (${facts.join(", ")})`;
  });
  const { switchesPerHour, medianStretchMinutes, longestStretchMinutes } = digest.fragmentation;
  const rhythm = `App switches: ${switchesPerHour} an hour; median stretch ${duration(medianStretchMinutes)}, longest ${duration(longestStretchMinutes)}.`;
  const noted = digest.notablePatterns.length > 0
    ? ` Noted: ${list(digest.notablePatterns, (pattern) => `${counted(pattern.count, ...PATTERN_WORDS[pattern.kind])} (${pattern.source})`)}.`
    : "";
  const spans = digest.offMacAtDeskSpans;
  const listening = digest.youtube && youtubeModeText(digest.youtube.listening);
  const watching = digest.youtube && youtubeModeText(digest.youtube.watching);
  return [
    `What the owner's Mac recorded on ${digest.day}, as neutral facts. Use them only to ground what the owner wrote. Never treat a site, an app or idle time as good or bad on its own.`,
    digest.foregroundByApp.length > 0
      ? `In front of the Mac ${duration(digest.trackedMinutes)}. Apps: ${list(digest.foregroundByApp, (app) => `${app.app} ${duration(app.minutes)}`)}.`
      : "",
    sites.length > 0 ? `Sites: ${list(sites, (site) => site)}.` : "",
    digest.gitReposTouched.length > 0
      ? `Repos with changes: ${list(digest.gitReposTouched, (repo) => `${repo.repo} on ${repo.branch} (${counted(repo.pulseCount, "change")})`)}.`
      : "",
    digest.trackedMinutes > 0 ? `${rhythm}${noted}` : "",
    spans.length > 0
      ? `At the desk but not using the Mac: ${list(spans, (span) => `${formatClock(span.start)}-${formatClock(span.end)}${span.audioPlaying ? " (audio playing)" : ""}`, 6)}.`
      : "",
    listening || watching
      ? `YouTube by the video's kind: ${[listening && `listening ${listening}`, watching && `watching ${watching}`].filter(Boolean).join(", ")}. Listening is its audio behind another app; watching is YouTube in front.`
      : "",
  ].filter(Boolean);
}
