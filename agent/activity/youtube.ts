import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Ollama } from "@/lib/ollama";
import { isYoutubeKind, watchUrl, YOUTUBE_KINDS, youtubePageTitle, youtubeVideo } from "@/lib/youtube";

// Fills youtube_videos during ingest: every video ID in new visits and
// samples, then for recent ones the channel from YouTube's public oEmbed (only
// the watch URL is sent) and a kind from the local model. Each step is bounded
// per run and resumes from the table, so a failure only waits for the next run.

export type YoutubeEnrichOptions = {
  now: Date;
  fetch: typeof fetch;
  /** Connects to the local model on first need. Null when none is available. */
  connectModel: () => Promise<Ollama | null>;
};

export type YoutubeSummary = {
  /** Videos seen for the first time. */
  newVideos: number;
  oembed: { fetched: number; failed: number; ms: number; skipped?: string };
  tags: { tagged: number; failed: number; ms: number; model: string | null; skipped?: string };
};

/** Only videos seen this recently are fetched and tagged; older history waits until it is seen again. */
const RECENT_MS = 14 * 24 * 60 * 60_000;
const MAX_FETCHES = 30;
const FETCH_CONCURRENCY = 5;
const FETCH_TIMEOUT_MS = 5_000;
/** oEmbed refusals (private, removed) before the video is tagged from its page title alone. */
const MAX_FETCH_TRIES = 3;
const MAX_TAGS = 30;
const TAG_BUDGET_MS = 90_000;
/** The first call loads the model. */
const TAG_TIMEOUT_MS = 60_000;

function cursorOf(db: Database, source: string): number {
  const row = db.query("SELECT cursor FROM ingest_cursors WHERE source = ?").get(source) as { cursor: string } | null;
  return Number(row?.cursor ?? 0);
}

/** New video IDs from visits and samples after each table's rowid cursor, with the history's page title. */
function discover(db: Database, now: Date): number {
  const before = (db.query("SELECT count(*) AS n FROM youtube_videos").get() as { n: number }).n;
  const upsert = db.query(`INSERT INTO youtube_videos (video_id, seen_at, on_music, title) VALUES (?, ?, ?, ?)
    ON CONFLICT (video_id) DO UPDATE SET seen_at = max(seen_at, excluded.seen_at),
      on_music = max(on_music, excluded.on_music), title = coalesce(title, excluded.title)`);
  const setCursor = db.query(`INSERT INTO ingest_cursors (source, cursor, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`);
  const sources = [
    { cursor: "youtube/browser_visits", table: "browser_visits", url: "url", title: "title", at: "visited_at" },
    { cursor: "youtube/window_samples", table: "window_samples", url: "browser_url", title: "NULL", at: "ts" },
  ];
  db.transaction(() => {
    for (const source of sources) {
      const from = cursorOf(db, source.cursor);
      const last = (db.query(`SELECT max(rowid) AS id FROM ${source.table}`).get() as { id: number | null }).id ?? 0;
      const rows = db.query(`SELECT ${source.url} AS url, ${source.title} AS title, ${source.at} AS at FROM ${source.table}
        WHERE rowid > ? AND rowid <= ? AND (${source.url} LIKE '%youtube.com/%' OR ${source.url} LIKE '%youtu.be/%')`)
        .all(from, last) as { url: string; title: string | null; at: string }[];
      for (const row of rows) {
        const video = youtubeVideo(row.url);
        if (video) upsert.run(video.id, row.at, video.music ? 1 : 0, youtubePageTitle(row.title));
      }
      setCursor.run(source.cursor, String(last), now.toISOString());
    }
  })();
  return (db.query("SELECT count(*) AS n FROM youtube_videos").get() as { n: number }).n - before;
}

const oembedSchema = z.object({ title: z.string().min(1), author_name: z.string().min(1) });

class Unreachable extends Error {}

/** oEmbed's title and channel, null when YouTube refuses the video. Throws `Unreachable` when YouTube can't be reached. */
async function oembed(fetchImpl: typeof fetch, id: string): Promise<z.infer<typeof oembedSchema> | null> {
  let response: Response;
  try {
    response = await fetchImpl(`https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl(id))}&format=json`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Unreachable((error as Error).message);
  }
  if (response.status >= 500 || response.status === 429) throw new Unreachable(`HTTP ${response.status}`);
  if (!response.ok) return null;
  const parsed = oembedSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

async function fetchChannels(db: Database, options: YoutubeEnrichOptions): Promise<YoutubeSummary["oembed"]> {
  const started = performance.now();
  const summary: YoutubeSummary["oembed"] = { fetched: 0, failed: 0, ms: 0 };
  const pending = (db.query(`SELECT video_id FROM youtube_videos WHERE fetched_at IS NULL AND fetch_tries < ? AND seen_at >= ?
    ORDER BY fetch_tries, seen_at DESC LIMIT ?`).all(MAX_FETCH_TRIES, new Date(options.now.getTime() - RECENT_MS).toISOString(), MAX_FETCHES) as { video_id: string }[])
    .map((row) => row.video_id);
  const found = db.query("UPDATE youtube_videos SET title = ?, channel = ?, fetched_at = ?, fetch_tries = fetch_tries + 1 WHERE video_id = ?");
  const refused = db.query("UPDATE youtube_videos SET fetch_tries = fetch_tries + 1 WHERE video_id = ?");
  try {
    for (let start = 0; start < pending.length; start += FETCH_CONCURRENCY) {
      const batch = pending.slice(start, start + FETCH_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((id) => oembed(options.fetch, id)));
      db.transaction(() => {
        results.forEach((result, index) => {
          if (result.status === "rejected") return;
          if (result.value) {
            found.run(result.value.title, result.value.author_name, options.now.toISOString(), batch[index]);
            summary.fetched += 1;
          } else {
            refused.run(batch[index]);
            summary.failed += 1;
          }
        });
      })();
      const unreachable = results.find((result) => result.status === "rejected");
      if (unreachable) throw (unreachable as PromiseRejectedResult).reason;
    }
  } catch (error) {
    summary.skipped = `oEmbed unreachable: ${(error as Error).message}`;
  }
  summary.ms = Math.round(performance.now() - started);
  return summary;
}

export const TAG_PROMPT = `You sort YouTube videos into one kind from the title and channel. Answer with JSON {"kind": "..."}.
Kinds:
- music: songs, albums, mixes, playlists, live sets, background or study music.
- learning: tutorials, lectures, courses, explainers, documentaries, how-to.
- work: software engineering, programming, AI and developer tools, startups, business, sales and marketing.
- entertainment: vlogs, comedy, gaming, sport, shows, trailers, reactions, podcasts for fun.
- other: news and anything that fits none of the above.
Pick work over learning when the subject is one of the work topics.`;

const tagFormat = {
  type: "object",
  properties: { kind: { type: "string", enum: [...YOUTUBE_KINDS] } },
  required: ["kind"],
};

async function tagKinds(db: Database, options: YoutubeEnrichOptions): Promise<YoutubeSummary["tags"]> {
  const started = performance.now();
  const summary: YoutubeSummary["tags"] = { tagged: 0, failed: 0, ms: 0, model: null };
  // Owner-corrected videos are tagged too, so eval can score the model against them.
  const pending = db.query(`SELECT video_id, title, channel FROM youtube_videos
    WHERE model_kind IS NULL AND on_music = 0 AND title IS NOT NULL AND (fetched_at IS NOT NULL OR fetch_tries >= ?) AND seen_at >= ?
    ORDER BY seen_at DESC LIMIT ?`).all(MAX_FETCH_TRIES, new Date(options.now.getTime() - RECENT_MS).toISOString(), MAX_TAGS) as
    { video_id: string; title: string; channel: string | null }[];
  if (pending.length === 0) return summary;
  const model = await options.connectModel();
  if (!model) {
    summary.skipped = "no local model";
    return summary;
  }
  summary.model = model.model;
  const save = db.query("UPDATE youtube_videos SET model_kind = ?, model = ?, tagged_at = ? WHERE video_id = ?");
  for (const video of pending) {
    if (performance.now() - started > TAG_BUDGET_MS) break;
    let reply: string;
    try {
      reply = await model.chat({
        system: TAG_PROMPT,
        user: `Title: ${video.title}\nChannel: ${video.channel ?? "unknown"}`,
        format: tagFormat,
        timeoutMs: TAG_TIMEOUT_MS,
      });
    } catch (error) {
      summary.skipped = `model unreachable: ${(error as Error).message}`;
      break;
    }
    let kind: unknown;
    try {
      kind = (JSON.parse(reply) as { kind?: unknown }).kind;
    } catch {
      kind = null;
    }
    if (isYoutubeKind(kind)) {
      save.run(kind, model.model, options.now.toISOString(), video.video_id);
      summary.tagged += 1;
    } else {
      summary.failed += 1;
    }
  }
  summary.ms = Math.round(performance.now() - started);
  return summary;
}

/** One enrichment pass. Never throws for the network or the model: the ingest it rides on must finish. */
export async function enrichYoutube(db: Database, options: YoutubeEnrichOptions): Promise<YoutubeSummary> {
  const newVideos = discover(db, options.now);
  const oembedSummary = await fetchChannels(db, options);
  return { newVideos, oembed: oembedSummary, tags: await tagKinds(db, options) };
}
