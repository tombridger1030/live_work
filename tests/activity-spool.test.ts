import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseSpoolLine, type ActivitySample } from "@/lib/activity-spool";

const sample: ActivitySample = {
  schemaVersion: 1,
  ts: "2026-12-03T17:00:00.000Z",
  appBundleId: "com.google.Chrome",
  appName: "Google Chrome",
  windowTitle: "Docs",
  focusedRole: "AXWebArea",
  browserUrl: "https://example.com/a",
  keyIdleSec: 1.5,
  mouseIdleSec: 0,
  scrollIdleSec: 12.3,
  audioPlaying: true,
  keysCount: 4,
  backspacesCount: 1,
  clicksCount: 0,
  scrollsCount: 0,
  redacted: false,
};
const line = (changes: Record<string, unknown>) => JSON.stringify({ ...sample, ...changes });

describe("parseSpoolLine", () => {
  test("accepts a full line and a degraded line with unknowns as null", () => {
    expect(parseSpoolLine(JSON.stringify(sample))).toEqual(sample);
    const degraded = line({
      windowTitle: null, focusedRole: null, browserUrl: null,
      keysCount: null, backspacesCount: null, clicksCount: null, scrollsCount: null,
    });
    expect(parseSpoolLine(degraded).keysCount).toBeNull();
  });

  test.each([
    ["another schema version", line({ schemaVersion: 2 })],
    ["an unknown key", line({ typedText: "hello" })],
    ["a missing key", JSON.stringify({ ...sample, audioPlaying: undefined })],
    ["a local timestamp", line({ ts: "2026-12-03T09:00:00.000-08:00" })],
    ["negative idle time", line({ keyIdleSec: -1 })],
    ["a fractional count", line({ keysCount: 1.5 })],
    ["mixed known and null counts", line({ clicksCount: null })],
    ["more backspaces than keys", line({ keysCount: 1, backspacesCount: 2 })],
    ["an unredacted password field", line({ focusedRole: "AXSecureTextField", windowTitle: null, browserUrl: null })],
    ["a redacted line that keeps its title", line({ redacted: true, browserUrl: null })],
    ["a redacted line that keeps its URL", line({ redacted: true, windowTitle: null })],
    ["a cut-off line", JSON.stringify(sample).slice(0, 40)],
  ])("rejects %s", (_name, text) => {
    expect(() => parseSpoolLine(text)).toThrow();
  });
});

// The privacy rules live in Swift, so these run the real collector source.
const canBuild = process.platform === "darwin" && Bun.which("swiftc") !== null;
const source = path.join(import.meta.dir, "..", "agent", "activity", "TallyActivity.swift");
let dir = "";
let binary = "";

describe.skipIf(!canBuild)("TallyActivity binary", () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "tally-activity-"));
    binary = path.join(dir, "TallyActivity");
    const build = spawnSync("swiftc", ["-O", "-framework", "AppKit", "-framework", "CoreAudio", source, "-o", binary]);
    if (build.status !== 0) throw new Error(build.stderr.toString());
  }, 120_000);
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const observation = {
    ts: "2026-12-03T17:00:00.000Z",
    appBundleId: "com.google.Chrome",
    appName: "Google Chrome",
    windowTitle: "Inbox",
    focusedRole: "AXTextArea",
    browserUrl: "https://mail.example.com/",
    keyIdleSec: 0.04,
    mouseIdleSec: 2.06,
    scrollIdleSec: 30,
    audioPlaying: false,
    counts: { keys: 7, backspaces: 2, clicks: 1, scrolls: 0 },
  };
  const render = (changes: Record<string, unknown>) => {
    const run = spawnSync(binary, ["--render-observation"], { input: JSON.stringify({ ...observation, ...changes }) });
    if (run.status !== 0) throw new Error(run.stderr.toString());
    return parseSpoolLine(run.stdout.toString().trim());
  };

  test("keeps an ordinary browser sample whole, rounded to tenths", () => {
    const { counts: _counts, ...fields } = observation;
    expect(render({})).toEqual({
      schemaVersion: 1, ...fields,
      keyIdleSec: 0, mouseIdleSec: 2.1, scrollIdleSec: 30,
      keysCount: 7, backspacesCount: 2, clicksCount: 1, scrollsCount: 0, redacted: false,
    });
  });

  test.each([
    "com.1password.1password", "com.agilebits.onepassword7", "com.apple.keychainaccess",
    "com.apple.Passwords", "com.bitwarden.desktop",
  ])("redacts the secret app %s", (appBundleId) => {
    const line = render({ appBundleId });
    expect(line).toMatchObject({ appBundleId, windowTitle: null, browserUrl: null, redacted: true });
  });

  test.each(["Search (Incognito)", "Private Browsing", "new tab - private browsing"])(
    "redacts the private window %s", (windowTitle) => {
      expect(render({ windowTitle })).toMatchObject({ windowTitle: null, browserUrl: null, redacted: true });
    });

  test("strips the title and URL around a password field but keeps its role", () => {
    expect(render({ focusedRole: "AXSecureTextField" }))
      .toMatchObject({ focusedRole: "AXSecureTextField", windowTitle: null, browserUrl: null, redacted: true });
  });

  test("writes null counts when Input Monitoring did not cover the interval, and real zeros when it did", () => {
    expect(render({ counts: null }))
      .toMatchObject({ keysCount: null, backspacesCount: null, clicksCount: null, scrollsCount: null });
    expect(render({ counts: { keys: 0, backspaces: 0, clicks: 0, scrolls: 0 } }))
      .toMatchObject({ keysCount: 0, backspacesCount: 0, clicksCount: 0, scrollsCount: 0 });
  });

  test("--once appends one valid line and a status file under TALLY_ACTIVITY_DIR", async () => {
    const root = path.join(dir, "once");
    const run = spawnSync(binary, ["--once"], { env: { ...process.env, TALLY_ACTIVITY_DIR: root } });
    expect(run.status).toBe(0);
    const files = await readdir(path.join(root, "activity-spool"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    const lines = (await readFile(path.join(root, "activity-spool", files[0]), "utf8")).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("");
    const written = parseSpoolLine(lines[0]);
    // One sample has no interval behind it, so its counts are unknown even with Input Monitoring.
    expect(written.keysCount).toBeNull();
    const status = JSON.parse(await readFile(path.join(root, "activity-collector-status.json"), "utf8"));
    expect(status).toEqual({ updatedAt: written.ts, axTrusted: expect.any(Boolean), inputListenTrusted: expect.any(Boolean) });
    if (!status.axTrusted) expect(written).toMatchObject({ windowTitle: null, focusedRole: null, browserUrl: null });
  });
});
