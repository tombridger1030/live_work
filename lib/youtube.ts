import type { BrowserVisitRow, WindowSampleRow, YoutubeVideoRow } from "@/lib/activity-schema";

// Which YouTube video was on, and whether the owner was watching it (YouTube in
// front) or listening to it (audio playing while another app is in front).
// Pure: the caller reads the rows. Kinds are neutral evidence for the review,
// never a verdict on the day.

export const YOUTUBE_KINDS = ["music", "learning", "work", "entertainment", "other"] as const;
export type YoutubeKind = (typeof YOUTUBE_KINDS)[number];
export type KindSource = "owner" | "url" | "model";

export function isYoutubeKind(value: unknown): value is YoutubeKind {
  return (YOUTUBE_KINDS as readonly unknown[]).includes(value);
}

export type YoutubeVideoRef = { id: string; music: boolean };

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** The video a URL plays: `youtube.com/watch?v=`, `youtu.be/`, `/shorts/`, or `music.youtube.com/watch?v=`. */
export function youtubeVideo(url: string | null): YoutubeVideoRef | null {
  if (!url || !/youtu/i.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  let id: string | null = null;
  if (host === "youtu.be") id = parsed.pathname.split("/")[1] ?? null;
  else if (/(^|\.)youtube\.com$/.test(host)) {
    if (parsed.pathname === "/watch") id = parsed.searchParams.get("v");
    else if (parsed.pathname.startsWith("/shorts/")) id = parsed.pathname.split("/")[2] ?? null;
  }
  return id && VIDEO_ID.test(id) ? { id, music: host === "music.youtube.com" } : null;
}

export const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

const YOUTUBE_SUFFIX = / - YouTube( Music)?$/;
const NOTIFICATION_COUNT = /^\(\d+\+?\)\s*/;

/**
 * A YouTube page title without the site suffix or the unread count, for
 * matching a window title to a history visit. Null when it is not a YouTube
 * page title or names no particular page.
 */
export function youtubePageTitle(title: string | null): string | null {
  if (!title || !YOUTUBE_SUFFIX.test(title)) return null;
  const bare = title.replace(YOUTUBE_SUFFIX, "").replace(NOTIFICATION_COUNT, "").trim();
  return bare || null;
}

/** What the owner set, else what the URL proves, else the model's tag. */
export function videoKind(video: Pick<YoutubeVideoRow, "owner_kind" | "on_music" | "model_kind">): { kind: YoutubeKind; source: KindSource } | null {
  if (video.owner_kind) return { kind: video.owner_kind, source: "owner" };
  if (video.on_music === 1) return { kind: "music", source: "url" };
  if (video.model_kind) return { kind: video.model_kind, source: "model" };
  return null;
}

export type AttributionSample = Pick<
  WindowSampleRow,
  "ts" | "browser_url" | "window_title" | "audio_playing" | "key_idle_sec" | "mouse_idle_sec" | "scroll_idle_sec"
>;
export type AttributionVisit = Pick<BrowserVisitRow, "visited_at" | "url" | "title">;

export type YoutubeMoment = {
  mode: "watching" | "listening";
  /** Null when YouTube was in front on a video page no URL or history title identified. */
  videoId: string | null;
};

/** Input this recent, or audio, means a video in front is being watched rather than left open. */
const WATCH_IDLE_SECONDS = 120;
/** A video opened this long before background audio starts still counts as its source. */
const LISTEN_LOOKBACK_MS = 5 * 60_000;
/** Silence this short (between songs, or a brief pause) does not end a listening run. */
const RUN_SILENCE_MS = 2 * 60_000;
/** A longer gap between samples means the collector wasn't sampling. */
const MAX_SAMPLE_GAP_MS = 10_000;

type Opened = { at: number; id: string };

function videoVisits(visits: readonly AttributionVisit[]): { opened: Opened[]; byTitle: Map<string, Opened[]> } {
  const byTitle = new Map<string, Opened[]>();
  const opened: Opened[] = [];
  for (const visit of visits) {
    const video = youtubeVideo(visit.url);
    if (!video) continue;
    const entry = { at: Date.parse(visit.visited_at), id: video.id };
    opened.push(entry);
    const title = youtubePageTitle(visit.title);
    if (title) byTitle.set(title, [...(byTitle.get(title) ?? []), entry]);
  }
  return { opened, byTitle };
}

function resolveFront(samples: readonly AttributionSample[], byTitle: ReadonlyMap<string, Opened[]>): ({ id: string | null } | null)[] {
  return samples.map((sample) => {
    const video = youtubeVideo(sample.browser_url);
    if (video) return { id: video.id };
    if (sample.browser_url) return null;
    const title = youtubePageTitle(sample.window_title);
    if (!title) return null;
    // The latest visit with this title, allowing a minute for history to lag the window.
    const at = Date.parse(sample.ts);
    const match = byTitle.get(title)?.filter((entry) => entry.at <= at + 60_000).at(-1);
    return { id: match?.id ?? null };
  });
}

/**
 * Each sample's YouTube mode, or null. A YouTube video in front is watching it.
 * Audio while YouTube is not in front is listening to the video opened most
 * recently inside that audio run or up to five minutes before it began, so a
 * later video in the run takes over. With no such video the audio is something
 * else. A YouTube page that plays no video (home, search) is not "in front".
 * With several YouTube tabs open this can name the wrong one.
 *
 * `samples` and `visits` ascend by time; `visits` may start before the samples
 * so a video opened just before them still counts.
 */
export function attributeYoutube(samples: readonly AttributionSample[], visits: readonly AttributionVisit[]): (YoutubeMoment | null)[] {
  return youtubeTimeline(samples, visits).moments;
}

/**
 * `attributeYoutube`'s moments, plus the video each sample shows in front
 * whether or not it is being watched: from its URL or, without one, its window
 * title matched to the history. `{ id: null }` is a video page nothing
 * identified; null is not a YouTube video page.
 */
export function youtubeTimeline(samples: readonly AttributionSample[], visits: readonly AttributionVisit[]): {
  front: ({ id: string | null } | null)[];
  moments: (YoutubeMoment | null)[];
} {
  const { opened, byTitle } = videoVisits(visits);
  const times = samples.map((sample) => Date.parse(sample.ts));
  const front = resolveFront(samples, byTitle);
  // A video seen in front counts as opened then, so the audio after switching away stays with it.
  front.forEach((seen, index) => {
    if (seen?.id) opened.push({ at: times[index], id: seen.id });
  });
  opened.sort((left, right) => left.at - right.at);

  let cursor = -1;
  const latestOpened = (at: number, since: number): string | null => {
    while (cursor + 1 < opened.length && opened[cursor + 1].at <= at) cursor += 1;
    return cursor >= 0 && opened[cursor].at >= since ? opened[cursor].id : null;
  };

  let runStart: number | null = null;
  let lastAudio = -Infinity;
  const moments = samples.map((sample, index): YoutubeMoment | null => {
    const at = times[index];
    const seen = front[index];
    const gap = index > 0 && at - times[index - 1] > MAX_SAMPLE_GAP_MS;
    if (seen || gap || at - lastAudio > RUN_SILENCE_MS) runStart = null;
    if (seen) {
      latestOpened(at, -Infinity);
      const idle = Math.min(sample.key_idle_sec, sample.mouse_idle_sec, sample.scroll_idle_sec);
      return sample.audio_playing === 1 || idle < WATCH_IDLE_SECONDS ? { mode: "watching", videoId: seen.id } : null;
    }
    if (sample.audio_playing !== 1) {
      latestOpened(at, -Infinity);
      return null;
    }
    runStart ??= at;
    lastAudio = at;
    const id = latestOpened(at, runStart - LISTEN_LOOKBACK_MS);
    return id ? { mode: "listening", videoId: id } : null;
  });
  return { front, moments };
}

export type KindEval = {
  /** Videos the owner gave a kind. */
  corrected: number;
  /** Of those, the ones the model also tagged. */
  compared: number;
  agreed: number;
  /** `agreed / compared`, null before any comparison. */
  accuracy: number | null;
  /** Each disagreement, most common first. */
  confusions: { owner: YoutubeKind; model: YoutubeKind; count: number }[];
};

/** How often the model's tag matches the owner's correction. */
export function evaluateKindTags(videos: readonly Pick<YoutubeVideoRow, "owner_kind" | "model_kind">[]): KindEval {
  const corrected = videos.filter((video) => video.owner_kind !== null);
  const compared = corrected.filter((video) => video.model_kind !== null);
  const agreed = compared.filter((video) => video.model_kind === video.owner_kind).length;
  const confusions = new Map<string, KindEval["confusions"][number]>();
  for (const { owner_kind: owner, model_kind: model } of compared) {
    if (!owner || !model || owner === model) continue;
    const entry = confusions.get(`${owner}/${model}`) ?? { owner, model, count: 0 };
    entry.count += 1;
    confusions.set(`${owner}/${model}`, entry);
  }
  return {
    corrected: corrected.length,
    compared: compared.length,
    agreed,
    accuracy: compared.length === 0 ? null : agreed / compared.length,
    confusions: [...confusions.values()].sort((left, right) => right.count - left.count || left.owner.localeCompare(right.owner) || left.model.localeCompare(right.model)),
  };
}
