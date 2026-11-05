import { afterAll, beforeAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { POST } from "@/app/api/plan/route";
import { createOwnerSessionToken, isOwnerReadAuthorized, OWNER_SESSION_COOKIE } from "@/lib/auth";
import { middleware } from "@/middleware";
import { NextRequest } from "next/server";
import { localDayKey, shiftDay } from "@/lib/time";

// The repository and the public site are open, and this route carries the owner's
// private plan. These guard the boundary, not the plan's rules (tests/plan.test.ts).
const SECRET = "plan-route-test-secret";
const today = localDayKey(new Date());
const block = (over = {}) => ({ id: "b1", day: today, start: 540, end: 600, title: "Private title", kind: "work", timer: true, ...over });
const cookie = () => `${OWNER_SESSION_COOKIE}=${createOwnerSessionToken(SECRET)}`;
const post = (body: unknown, headers: Record<string, string> = {}) => new Request("https://example.test/api/plan", {
  method: "POST",
  headers: { "content-type": "application/json", origin: "https://example.test", ...headers },
  body: JSON.stringify(body),
});
const dataDir = `${tmpdir()}/plan-route-${crypto.randomUUID()}`;

beforeAll(() => {
  process.env.OWNER_SECRET = SECRET;
  process.env.WORK_LIVE_DATA_DIR = dataDir;
});
afterAll(async () => {
  delete process.env.OWNER_SECRET;
  delete process.env.WORK_LIVE_DATA_DIR;
  await rm(dataDir, { recursive: true, force: true });
});

test("a visitor with no session can't save, and learns nothing", async () => {
  const response = await POST(post({ op: "upsert", block: block() }));
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain("Private title");
});

test("another site can't save using the owner's cookie", async () => {
  const response = await POST(post({ op: "upsert", block: block() }, { cookie: cookie(), origin: "https://evil.test" }));
  expect(response.status).toBe(401);
});

test("a forged cookie is refused", async () => {
  const response = await POST(post({ op: "stop" }, { cookie: `${OWNER_SESSION_COOKIE}=123.deadbeef` }));
  expect(response.status).toBe(401);
});

test("the owner saves, and a saved edit survives into the next one", async () => {
  const first = await POST(post({ op: "upsert", block: block() }, { cookie: cookie() }));
  expect(first.status).toBe(200);
  const second = await POST(post({ op: "upsert", block: block({ id: "b2", start: 600, end: 660 }) }, { cookie: cookie() }));
  const { doc } = (await second.json()) as { doc: { blocks: { id: string }[] } };
  expect(doc.blocks.map((saved) => saved.id)).toEqual(["b1", "b2"]);
});

test("a past day is refused by the server, with a message the page can show", async () => {
  const response = await POST(post({ op: "upsert", block: block({ id: "old", day: shiftDay(today, -1) }) }, { cookie: cookie() }));
  expect(response.status).toBe(409);
  expect(((await response.json()) as { error: string }).error).toBe("Past days are locked.");
});

test("malformed changes are refused", async () => {
  expect((await POST(post({ op: "wipe" }, { cookie: cookie() }))).status).toBe(400);
});

test("the server's clock sets timer times, whatever the browser sends", async () => {
  const response = await POST(post({ op: "start", blockId: "b1", startedAt: "1999-01-01T00:00:00.000Z" }, { cookie: cookie() }));
  const { doc } = (await response.json()) as { doc: { run: { startedAt: string } } };
  expect(new Date(doc.run.startedAt).getFullYear()).toBeGreaterThan(2000);
});

test("reads need a session, and the Tailscale header means nothing on Vercel", () => {
  const read = (headers: Record<string, string>) => isOwnerReadAuthorized(new Request("https://example.test/plan", { headers }), SECRET);
  expect(read({})).toBe(false);
  expect(read({ cookie: cookie() })).toBe(true);
  process.env.VERCEL = "1";
  try {
    expect(read({ "tailscale-user-login": "anyone@example.test" })).toBe(false);
  } finally {
    delete process.env.VERCEL;
  }
});

test("the deployed site lets plan saves reach the route", () => {
  process.env.VERCEL = "1";
  try {
    const response = middleware(new NextRequest("https://example.test/api/plan", { method: "POST" }));
    expect(response.status).not.toBe(503);
  } finally {
    delete process.env.VERCEL;
  }
});

