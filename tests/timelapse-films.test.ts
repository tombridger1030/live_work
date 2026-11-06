import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { byteRange, defaultFilmStore } from "@/lib/timelapse-films";

test("byteRange serves the whole file without a header", () => {
  expect(byteRange(null, 100)).toEqual({ start: 0, end: 99 });
});

test("byteRange answers the ranges video players send", () => {
  expect(byteRange("bytes=0-1", 100)).toEqual({ start: 0, end: 1 });
  expect(byteRange("bytes=50-", 100)).toEqual({ start: 50, end: 99 });
  expect(byteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  expect(byteRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
});

test("byteRange refuses ranges it can't serve", () => {
  expect(byteRange("bytes=100-", 100)).toBeNull();
  expect(byteRange("bytes=5-2", 100)).toBeNull();
  expect(byteRange("bytes=-", 100)).toBeNull();
  expect(byteRange("bytes=0-1,5-6", 100)).toBeNull();
  expect(byteRange("items=0-1", 100)).toBeNull();
});

let folder: string | null = null;
const saved = { ...process.env };
afterEach(async () => {
  process.env = { ...saved };
  if (folder) await rm(folder, { recursive: true, force: true });
  folder = null;
});

async function localStore() {
  folder = await mkdtemp(path.join(tmpdir(), "tally-films-"));
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.VERCEL;
  process.env.WORK_LIVE_DATA_DIR = folder;
  return defaultFilmStore();
}

test("a saved film is listed newest first and reads back by shape", async () => {
  const store = await localStore();
  expect(await store.days()).toEqual([]);
  await store.save("2026-11-04", "16x9", Buffer.from("four"));
  await store.save("2026-11-05", "16x9", Buffer.from("five"));
  await store.save("2026-11-05", "9x16", Buffer.from("tall"));
  expect(await store.days()).toEqual(["2026-11-05", "2026-11-04"]);
  expect((await store.read("2026-11-05", "9x16"))?.toString()).toBe("tall");
  expect(await store.read("2026-11-03", "16x9")).toBeNull();
});

test("a rebuilt day replaces its film", async () => {
  const store = await localStore();
  await store.save("2026-11-05", "16x9", Buffer.from("first"));
  await store.save("2026-11-05", "16x9", Buffer.from("second"));
  expect((await store.read("2026-11-05", "16x9"))?.toString()).toBe("second");
  expect(await store.days()).toEqual(["2026-11-05"]);
});

test("a malformed day is refused before touching storage", async () => {
  const store = await localStore();
  await expect(store.save("../x", "16x9", Buffer.from("x"))).rejects.toThrow(
    TypeError,
  );
});

test("the public deployment lets the film route through to its own owner and token checks", async () => {
  const { middleware } = await import("@/middleware");
  const { NextRequest } = await import("next/server");
  process.env.VERCEL = "1";
  for (const method of ["GET", "PUT"]) {
    const response = middleware(
      new NextRequest("https://example.test/api/plan/timelapse/film", { method }),
    );
    expect(response.status).not.toBe(503);
  }
});
