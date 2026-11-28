import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import { clockInDues } from "@/lib/clock-in";
import { applyPlanChange, emptyPlanDoc, parsePlanDoc, type PlanChange, type PlanDoc } from "@/lib/plan";

const PLAN_PATHNAME = "private/plan.json";
const MAX_WRITE_ATTEMPTS = 8;

/**
 * One atomic document. Null ETag means absent. `write` returns false only on a
 * lost race (the caller rebases and retries); every other failure throws.
 */
export type PlanStore = {
  read(): Promise<{ doc: PlanDoc; etag: string | null }>;
  write(doc: PlanDoc, etag: string | null): Promise<boolean>;
};

/**
 * Private Blob document. The plan, its titles and its timers never go through
 * the public mirror and never appear in a public payload. Reads ask for identity
 * encoding because compression weakens the ETag compare-and-swap depends on.
 */
export function createBlobPlanStore(blob = { get, put }): PlanStore {
  return {
    async read() {
      const result = await blob.get(PLAN_PATHNAME, { access: "private", useCache: false, headers: { "accept-encoding": "identity" } });
      if (!result) return { doc: emptyPlanDoc(), etag: null };
      if (result.statusCode !== 200) throw new Error("Plan read failed");
      if (!result.blob.etag || result.blob.etag.startsWith("W/")) throw new Error("Plan requires a strong ETag");
      return { doc: parsePlanDoc(await new Response(result.stream).json()), etag: result.blob.etag };
    },
    async write(doc, etag) {
      try {
        await blob.put(PLAN_PATHNAME, JSON.stringify(doc), {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: etag !== null,
          ...(etag === null ? {} : { ifMatch: etag }),
          contentType: "application/json",
          cacheControlMaxAge: 60,
        });
        return true;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return false;
        if (etag === null && error instanceof Error && /already exists/i.test(error.message)) return false;
        throw error;
      }
    },
  };
}

/** A file in the gitignored data root, for a machine without Blob credentials. One process only. */
export function createFilePlanStore(file: string): PlanStore {
  const etagOf = (text: string) => createHash("sha256").update(text).digest("hex");
  return {
    async read() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { doc: emptyPlanDoc(), etag: null };
        throw error;
      }
      return { doc: parsePlanDoc(JSON.parse(text)), etag: etagOf(text) };
    },
    async write(doc, etag) {
      const current = await this.read();
      if (current.etag !== etag) return false;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(doc));
      return true;
    },
  };
}

/** Blob when configured. On Vercel, missing credentials throw: the filesystem there doesn't survive a request. */
export function defaultPlanStore(): PlanStore {
  if (process.env.BLOB_READ_WRITE_TOKEN) return createBlobPlanStore();
  if (process.env.VERCEL) throw new Error("Plan storage is not configured");
  return createFilePlanStore(path.join(process.env.WORK_LIVE_DATA_DIR || path.join(process.cwd(), ".work-live"), "plan.json"));
}

/**
 * Each day's clock-in deadline from the saved Plan (see `clockInDues`). A failed
 * read logs and returns no deadlines, so every day falls back to its cap rather
 * than taking the page or the nudge down.
 */
export async function readClockInDues(): Promise<Map<string, string>> {
  try {
    return clockInDues((await defaultPlanStore().read()).doc.blocks);
  } catch (error) {
    console.warn("[work-live] Could not read the Plan for clock-in deadlines", (error as Error).message);
    return new Map();
  }
}

/**
 * Applies one change against the latest saved document, rebasing on lost races.
 * Throws PlanRuleError if the rules refuse it, and a plain Error if storage fails
 * or stays contended, so a change is never reported saved unless it was written.
 */
export async function updatePlan(store: PlanStore, change: PlanChange, today: string, nowIso: string): Promise<PlanDoc> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const { doc, etag } = await store.read();
    const next = applyPlanChange(doc, change, today, nowIso);
    if (await store.write(next, etag)) return next;
  }
  throw new Error("Plan is busy; retry the edit");
}
