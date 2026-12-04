import { describe, expect, test } from "bun:test";
import {
  activityPromptLines,
  buildActivityDigest,
  MAX_DIGEST_BYTES,
  parseActivityDigest,
  type ActivityDigestInput,
  type DayActivityDigest,
  type DigestPulse,
  type DigestSample,
  type DigestVisit,
} from "@/lib/activity-digest";
import { emptyPlanDoc } from "@/lib/plan";
import type { PresenceFrame } from "@/lib/plan-actuals";
import { voicePrompt } from "@/lib/plan-voice";

const TZ = "Etc/GMT+7";
const DAY = "2026-12-02";
const instant = (clock: string, plusSeconds = 0) => Date.parse(`${DAY}T${clock}:00-07:00`) + plusSeconds * 1000;
const minute = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

const TERMINAL = { app_bundle_id: "com.apple.Terminal", app_name: "Terminal" };
const ASIDE = { app_bundle_id: "at.studio.AsideBrowser", app_name: "Aside" };
const typing = { key_idle_sec: 0.4, mouse_idle_sec: 2, scroll_idle_sec: 40, keys_count: 6 };
const hands = (idle: number) => ({ key_idle_sec: idle, mouse_idle_sec: idle, scroll_idle_sec: idle, keys_count: 0 });

type Segment = [seconds: number, fields: Partial<DigestSample> | ((elapsed: number) => Partial<DigestSample>)];

/** Contiguous 2-second samples from `clock`, one segment after another. */
function timeline(clock: string, ...segments: Segment[]): DigestSample[] {
  const samples: DigestSample[] = [];
  let offset = 0;
  for (const [seconds, fields] of segments) {
    for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
      samples.push({
        ts: new Date(instant(clock, offset + elapsed)).toISOString(),
        ...TERMINAL,
        browser_url: null,
        window_title: null,
        ...typing,
        audio_playing: 0,
        redacted: 0,
        ...(typeof fields === "function" ? fields(elapsed) : fields),
      });
    }
    offset += seconds;
  }
  return samples;
}

const visit = (clock: string, url: string, search: string | null = null, browser: DigestVisit["browser"] = "aside"): DigestVisit => {
  const parsed = new URL(url);
  return { browser, visited_at: new Date(instant(clock)).toISOString(), domain: parsed.hostname, path: parsed.pathname, search_query: search };
};

const present = (from: string, to: string, isPresent = true): PresenceFrame[] => {
  const frames: PresenceFrame[] = [];
  for (let at = minute(from); at <= minute(to); at += 5) frames.push({ minute: at, present: isPresent });
  return frames;
};

function digest(over: Partial<ActivityDigestInput>): DayActivityDigest {
  return buildActivityDigest({
    day: DAY,
    generatedAt: "2026-12-03T05:00:00.000Z",
    timeZone: TZ,
    samples: [],
    visits: [],
    pulses: [],
    reposSeenBefore: new Set(),
    presence: [],
    youtubeVisits: [],
    videoKinds: new Map(),
    ...over,
  });
}

describe("where the time went", () => {
  test("YouTube playing behind Terminal is audio, not YouTube time", () => {
    const result = digest({
      samples: timeline("10:00", [600, { ...TERMINAL, audio_playing: 1 }]),
      visits: [visit("09:58", "https://www.youtube.com/watch?v=private-video-id")],
    });
    expect(result.trackedMinutes).toBe(10);
    expect(result.foregroundByApp).toEqual([{ app: "Terminal", minutes: 10, activeInputMinutes: 10 }]);
    expect(result.foregroundByDomain).toEqual([{ domain: "youtube.com", minutes: 0, visits: 1, searchQueriesCount: 0 }]);
    expect(result.notablePatterns).toEqual([]);
  });

  test("a 30-second switch to YouTube while music plays, then back, is a short audio switch", () => {
    const result = digest({
      samples: timeline(
        "10:00",
        [300, { ...TERMINAL, audio_playing: 1 }],
        [30, { ...ASIDE, browser_url: "https://www.youtube.com/watch?v=song", audio_playing: 1 }],
        [300, { ...TERMINAL, audio_playing: 1 }],
      ),
    });
    expect(result.notablePatterns).toEqual([{ kind: "short_audio_switch", source: "youtube.com", count: 1, minutes: 0.5, at: [minute("10:05")] }]);
  });

  test("three minutes on YouTube is not a short switch, and nor is a switch that doesn't come back", () => {
    const long = digest({
      samples: timeline("10:00", [300, TERMINAL], [180, { ...ASIDE, browser_url: "https://youtube.com/watch?v=a", audio_playing: 1 }], [300, TERMINAL]),
    });
    const elsewhere = digest({
      samples: timeline("10:00", [300, TERMINAL], [30, { ...ASIDE, browser_url: "https://youtube.com/watch?v=a", audio_playing: 1 }], [300, { app_bundle_id: "com.apple.mail", app_name: "Mail" }]),
    });
    expect(long.notablePatterns.filter((pattern) => pattern.kind === "short_audio_switch")).toEqual([]);
    expect(elsewhere.notablePatterns.filter((pattern) => pattern.kind === "short_audio_switch")).toEqual([]);
  });

  test("an X search is a lookup; six quiet minutes on the X home feed is a feed span", () => {
    const result = digest({
      samples: timeline(
        "10:00",
        [60, { ...ASIDE, browser_url: "https://x.com/search?q=private+query", ...typing }],
        [360, { ...ASIDE, browser_url: "https://x.com/home", key_idle_sec: 90, mouse_idle_sec: 1, scroll_idle_sec: 0.5, keys_count: 0 }],
      ),
      visits: [visit("10:00", "https://x.com/search?q=private+query", "private query")],
    });
    expect(result.notablePatterns).toEqual([
      { kind: "search_lookup", source: "x.com", count: 1, minutes: 0, at: [minute("10:00")] },
      { kind: "feed_scroll", source: "x.com", count: 1, minutes: 6, at: [minute("10:01")] },
    ]);
    const typed = digest({ samples: timeline("10:00", [360, { ...ASIDE, browser_url: "https://x.com/home", ...typing }]) });
    expect(typed.notablePatterns).toEqual([]);
  });

  test("a browser with no URL in its samples takes the page its history last recorded", () => {
    const result = digest({
      samples: timeline("10:00", [120, ASIDE], [120, { ...ASIDE, redacted: 1 }]),
      visits: [visit("09:59", "https://github.com/owner/private-repo/pull/12"), visit("10:00", "https://news.example.com/", null, "chrome")],
    });
    expect(result.foregroundByDomain[0]).toEqual({ domain: "github.com", minutes: 2, visits: 1, searchQueriesCount: 0 });
    expect(result.foregroundByApp).toEqual([{ app: "Aside", minutes: 4, activeInputMinutes: 4 }]);
  });

  test("rhythm counts app switches and the stretches between them, and a sampling gap is not a switch", () => {
    const morning = timeline("10:00", [600, TERMINAL], [120, ASIDE], [300, TERMINAL]);
    const afternoon = timeline("14:00", [600, TERMINAL]);
    const result = digest({ samples: [...morning, ...afternoon] });
    // Two switches in 27 tracked minutes. Stretches of 10, 2, 5 and 10 minutes.
    expect(result.trackedMinutes).toBe(27);
    expect(result.fragmentation).toEqual({ switchesPerHour: 4.4, medianStretchMinutes: 7.5, longestStretchMinutes: 10 });
  });
});

describe("at the desk, off the Mac", () => {
  // Typing until 10:05, hands off for six minutes, then typing again.
  const samples = timeline("10:00", [300, typing], [360, (elapsed) => hands(0.5 + elapsed)], [300, typing]);

  test("the webcam seeing the owner while the Mac is idle over two minutes is a span from the last input", () => {
    const result = digest({ samples, presence: present("09:55", "10:20") });
    expect(result.presenceAvailable).toBe(true);
    expect(result.offMacAtDeskSpans).toEqual([{ start: minute("10:05"), end: minute("10:11"), audioPlaying: false }]);
  });

  test("an idle Mac with nobody at the desk is not a span", () => {
    const result = digest({ samples, presence: present("09:55", "10:20", false) });
    expect(result.offMacAtDeskSpans).toEqual([]);
  });

  test("without check-ins the card says so instead of showing none", () => {
    const result = digest({ samples, presence: null });
    expect(result.presenceAvailable).toBe(false);
    expect(result.offMacAtDeskSpans).toEqual([]);
  });

  test("an idle stretch too short to matter is left out", () => {
    const short = timeline("10:00", [300, typing], [150, (elapsed) => hands(0.5 + elapsed)], [300, typing]);
    expect(digest({ samples: short, presence: present("09:55", "10:20") }).offMacAtDeskSpans).toEqual([]);
  });
});

describe("repos", () => {
  const pulse = (clock: string, repo: string, dirty: number, branch = "main"): DigestPulse => ({ ts: new Date(instant(clock)).toISOString(), repo_name: repo, branch, dirty_files: dirty });

  test("a repo's first pulse ever is its baseline; later pulses are changes", () => {
    const result = digest({
      pulses: [pulse("09:00", "tally", 0), pulse("09:00", "quiet", 3), pulse("10:00", "tally", 4, "feature"), pulse("11:00", "tally", 2, "feature"), pulse("11:00", "seen", 1)],
      reposSeenBefore: new Set(["seen"]),
    });
    expect(result.gitReposTouched).toEqual([
      { repo: "tally", branch: "feature", pulseCount: 2, changedFiles: 4 },
      { repo: "seen", branch: "main", pulseCount: 1, changedFiles: 1 },
    ]);
  });
});

describe("YouTube by kind", () => {
  const SONG = "dQw4w9WgXcQ";
  const SHOW = "M7lc1UVf-VE";
  const LECTURE = "aqz-KE-bpKQ";
  const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
  const youtubeVisit = (clock: string, id: string) => ({ visited_at: new Date(instant(clock)).toISOString(), url: watch(id), title: "Private video title - YouTube" });
  const day = () => digest({
    samples: timeline(
      "10:00",
      [600, { ...ASIDE, browser_url: watch(SHOW), audio_playing: 1 }],
      [240, { ...ASIDE, browser_url: watch(LECTURE), audio_playing: 1 }],
      [1800, { ...TERMINAL, audio_playing: 1 }],
      [300, { ...TERMINAL, audio_playing: 0 }],
      [600, { ...TERMINAL, audio_playing: 1 }],
    ),
    youtubeVisits: [youtubeVisit("10:20", SONG)],
    videoKinds: new Map([[SONG, "music"], [SHOW, "entertainment"], [LECTURE, "learning"]]),
  });

  test("a video in front is watching; audio behind Terminal is listening to the last video opened, and after a long silence it is not YouTube", () => {
    expect(day().youtube).toEqual({
      watching: { music: 0, learning: 4, work: 0, entertainment: 10, other: 0, untagged: 0 },
      listening: { music: 24, learning: 6, work: 0, entertainment: 0, other: 0, untagged: 0 },
    });
  });

  test("the card's line and the review prompt say it in minutes, with no title, channel or video ID", () => {
    const result = day();
    const text = JSON.stringify(result);
    for (const secret of [SONG, SHOW, LECTURE, "Private video title", "watch?v="]) expect(text).not.toContain(secret);
    const line = activityPromptLines(result).find((entry) => entry.startsWith("YouTube"));
    expect(line).toBe("YouTube by the video's kind: listening 30m (music 24m, learning 6m), watching 14m (entertainment 10m, learning 4m). Listening is its audio behind another app; watching is YouTube in front.");
    expect(line).not.toMatch(/drift|distract|wast|unproductive/i);
  });

  test("the digest carries only minutes per kind; old digests without it still parse", () => {
    const good = day();
    expect(parseActivityDigest(JSON.parse(JSON.stringify(good)))).toEqual(good);
    const { youtube: _youtube, ...old } = good;
    expect(parseActivityDigest(old)).toEqual(old);
    expect(activityPromptLines(old).some((entry) => entry.startsWith("YouTube"))).toBe(false);
    const bad: unknown[] = [
      { ...good, youtube: { ...good.youtube, other: good.youtube?.watching } },
      { ...good, youtube: { watching: { ...good.youtube?.watching, videoId: SONG }, listening: good.youtube?.listening } },
      { ...good, youtube: { watching: { ...good.youtube?.watching, title: 1 }, listening: good.youtube?.listening } },
      { ...good, youtube: { watching: { music: 1 }, listening: good.youtube?.listening } },
      { ...good, youtube: { watching: good.youtube?.watching, listening: { ...good.youtube?.listening, music: -1 } } },
    ];
    for (const value of bad) expect(() => parseActivityDigest(value)).toThrow();
  });

  test("a video not yet tagged counts as untagged, and audio with no video before it is not YouTube", () => {
    const result = digest({
      samples: timeline("10:00", [120, { ...ASIDE, browser_url: watch(SHOW), audio_playing: 1 }], [600, { ...TERMINAL, audio_playing: 1 }]),
      youtubeVisits: [],
    });
    expect(result.youtube?.watching.untagged).toBe(2);
    expect(result.youtube?.listening.untagged).toBe(10);
    const silent = digest({ samples: timeline("10:00", [600, { ...TERMINAL, audio_playing: 1 }]), youtubeVisits: [youtubeVisit("09:00", SONG)] });
    expect(silent.youtube?.listening).toEqual({ music: 0, learning: 0, work: 0, entertainment: 0, other: 0, untagged: 0 });
  });
});

describe("privacy at the boundary", () => {
  const full = () => digest({
    samples: timeline("10:00", [600, { ...ASIDE, browser_url: "https://www.google.com/search?q=secret+medical+question" }]),
    visits: [visit("10:00", "https://www.google.com/search?q=secret+medical+question", "secret medical question")],
    pulses: [],
    presence: present("09:55", "10:20"),
  });

  test("a built digest carries hostnames and counts, never URLs, paths or queries", () => {
    const text = JSON.stringify(full());
    expect(text).toContain("google.com");
    expect(text).not.toMatch(/https?:|\/search|secret|medical|q=/);
    expect(parseActivityDigest(JSON.parse(text))).toEqual(full());
  });

  test("raw URLs, paths, unknown keys and oversized payloads are refused", () => {
    const good = full();
    const bad: unknown[] = [
      { ...good, foregroundByApp: [{ app: "https://example.com/private", minutes: 1, activeInputMinutes: 0 }] },
      { ...good, foregroundByDomain: [{ domain: "google.com/search?q=x", minutes: 1, visits: 1, searchQueriesCount: 1 }] },
      { ...good, notablePatterns: [{ kind: "drift", source: "x.com", count: 1, minutes: 1, at: [] }] },
      { ...good, title: "Private page title" },
      { ...good, gitReposTouched: [{ repo: "tally", branch: "main", pulseCount: 1, changedFiles: 1, path: "/Users/me" }] },
      { ...good, padding: "x".repeat(MAX_DIGEST_BYTES) },
    ];
    for (const value of bad) expect(() => parseActivityDigest(value)).toThrow();
  });

  test("a URL-looking app or repo name is hidden rather than failing the whole day", () => {
    const result = digest({ samples: timeline("10:00", [60, { app_bundle_id: "x", app_name: "file:///Users/me/notes.txt" }]) });
    expect(result.foregroundByApp[0].app).toBe("(hidden)");
    expect(() => parseActivityDigest(result)).not.toThrow();
  });
});

describe("the review prompt", () => {
  const day = digest({
    samples: timeline("10:00", [300, typing], [360, (elapsed) => hands(0.5 + elapsed)], [300, { ...ASIDE, browser_url: "https://github.com/a/b" }]),
    visits: [visit("10:12", "https://github.com/a/b")],
    pulses: [
      { ts: new Date(instant("09:00")).toISOString(), repo_name: "tally", branch: "main", dirty_files: 0 },
      { ts: new Date(instant("10:30")).toISOString(), repo_name: "tally", branch: "main", dirty_files: 3 },
    ],
    presence: present("09:55", "10:30"),
  });

  test("gets four to six factual lines, with the off-Mac span's times", () => {
    const lines = activityPromptLines(day);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.join("\n")).toContain("10:05-10:11");
    expect(lines.join("\n")).toContain("tally on main (1 change)");
    expect(lines.join("\n")).not.toMatch(/drift|distract|wast|unproductive/i);
  });

  test("includes the digest only when there is one", () => {
    const withDigest = voicePrompt(emptyPlanDoc(), DAY, "2026-12-03", day);
    const without = voicePrompt(emptyPlanDoc(), DAY, "2026-12-03");
    for (const line of activityPromptLines(day)) expect(withDigest).toContain(line);
    expect(without).not.toContain("Mac recorded");
  });
});
