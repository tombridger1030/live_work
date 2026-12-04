import { describe, expect, test } from "bun:test";
import {
  attributeYoutube,
  evaluateKindTags,
  youtubePageTitle,
  youtubeVideo,
  type AttributionSample,
  type AttributionVisit,
} from "@/lib/youtube";

const SONG = "dQw4w9WgXcQ";
const TALK = "M7lc1UVf-VE";
const T0 = Date.parse("2026-12-03T17:00:00.000Z");
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** Two-second samples covering `[from, to)` seconds. */
function samples(from: number, to: number, fields: Partial<AttributionSample> = {}): AttributionSample[] {
  const rows: AttributionSample[] = [];
  for (let at = from; at < to; at += 2) {
    rows.push({ ts: iso(at), browser_url: null, window_title: "editor", audio_playing: 0, key_idle_sec: 0.5, mouse_idle_sec: 1, scroll_idle_sec: 30, ...fields });
  }
  return rows;
}
const visit = (seconds: number, id: string, title: string | null = null): AttributionVisit =>
  ({ visited_at: iso(seconds), url: `https://www.youtube.com/watch?v=${id}`, title });
const modes = (result: ReturnType<typeof attributeYoutube>) => result.map((moment) => (moment ? `${moment.mode}:${moment.videoId}` : "-"));
const counts = (result: ReturnType<typeof attributeYoutube>) => {
  const tally: Record<string, number> = {};
  for (const key of modes(result)) tally[key] = (tally[key] ?? 0) + 1;
  return tally;
};

describe("which video a URL or title names", () => {
  test("watch, youtu.be, shorts and YouTube Music URLs give the video; other YouTube pages don't", () => {
    expect(youtubeVideo(`https://www.youtube.com/watch?v=${SONG}&list=RD`)).toEqual({ id: SONG, music: false });
    expect(youtubeVideo(`https://youtu.be/${SONG}?t=10`)).toEqual({ id: SONG, music: false });
    expect(youtubeVideo(`https://m.youtube.com/shorts/${SONG}`)).toEqual({ id: SONG, music: false });
    expect(youtubeVideo(`https://music.youtube.com/watch?v=${SONG}`)).toEqual({ id: SONG, music: true });
    for (const url of ["https://www.youtube.com/", "https://www.youtube.com/results?search_query=x", "https://www.youtube.com/watch?v=short", "https://notyoutube.com/watch?v=dQw4w9WgXcQ", "not a url", null]) {
      expect(youtubeVideo(url)).toBeNull();
    }
  });

  test("a page title loses the site suffix and unread count; the home page names nothing", () => {
    expect(youtubePageTitle("(3) Lofi beats - YouTube")).toBe("Lofi beats");
    expect(youtubePageTitle("Lofi beats - YouTube Music")).toBe("Lofi beats");
    expect(youtubePageTitle("YouTube")).toBeNull();
    expect(youtubePageTitle("Lofi beats")).toBeNull();
  });
});

describe("watching or listening", () => {
  test("a video in front is watching; its audio behind the editor afterwards is listening to it", () => {
    const result = attributeYoutube([
      ...samples(0, 60, { browser_url: `https://www.youtube.com/watch?v=${SONG}`, audio_playing: 1 }),
      ...samples(60, 600, { audio_playing: 1 }),
    ], []);
    expect(counts(result)).toEqual({ [`watching:${SONG}`]: 30, [`listening:${SONG}`]: 270 });
  });

  test("audio behind another app takes the video opened shortly before, and a later one in the run takes over", () => {
    const result = attributeYoutube(samples(0, 600, { audio_playing: 1 }), [visit(-120, SONG), visit(300, TALK)]);
    expect(counts(result)).toEqual({ [`listening:${SONG}`]: 150, [`listening:${TALK}`]: 150 });
  });

  test("audio with no YouTube video opened in the five minutes before it is other audio", () => {
    expect(counts(attributeYoutube(samples(0, 120, { audio_playing: 1 }), [visit(-400, SONG)]))).toEqual({ "-": 60 });
    expect(counts(attributeYoutube(samples(0, 120, { audio_playing: 1 }), []))).toEqual({ "-": 60 });
  });

  test("a short silence between songs keeps the run; a long one ends it", () => {
    const short = attributeYoutube([...samples(0, 60, { audio_playing: 1 }), ...samples(60, 120), ...samples(120, 180, { audio_playing: 1 })], [visit(-60, SONG)]);
    expect(counts(short)).toEqual({ [`listening:${SONG}`]: 60, "-": 30 });
    const long = attributeYoutube([...samples(0, 60, { audio_playing: 1 }), ...samples(60, 600), ...samples(600, 660, { audio_playing: 1 })], [visit(-60, SONG)]);
    expect(counts(long)).toEqual({ [`listening:${SONG}`]: 30, "-": 300 });
  });

  test("a window title with no URL finds the video through the history's title", () => {
    const result = attributeYoutube(samples(0, 20, { window_title: "(1) Talk - YouTube", audio_playing: 1 }), [visit(-30, TALK, "Talk - YouTube"), visit(-20, SONG, "Song - YouTube")]);
    expect(counts(result)).toEqual({ [`watching:${TALK}`]: 10 });
    const unknown = attributeYoutube(samples(0, 20, { window_title: "Unseen - YouTube", audio_playing: 1 }), []);
    expect(counts(unknown)).toEqual({ "watching:null": 10 });
  });

  test("a silent video left in front with no input is not watched", () => {
    const idle = { key_idle_sec: 600, mouse_idle_sec: 600, scroll_idle_sec: 600 };
    const result = attributeYoutube(samples(0, 20, { browser_url: `https://www.youtube.com/watch?v=${SONG}`, ...idle }), []);
    expect(counts(result)).toEqual({ "-": 10 });
  });
});

test("model accuracy counts only videos both the owner and the model tagged", () => {
  expect(evaluateKindTags([
    { owner_kind: "music", model_kind: "music" },
    { owner_kind: "work", model_kind: "learning" },
    { owner_kind: "work", model_kind: "learning" },
    { owner_kind: "learning", model_kind: null },
    { owner_kind: null, model_kind: "entertainment" },
  ])).toEqual({
    corrected: 4,
    compared: 3,
    agreed: 1,
    accuracy: 1 / 3,
    confusions: [{ owner: "work", model: "learning", count: 2 }],
  });
});
