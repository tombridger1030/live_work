import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { get, put } from "@vercel/blob";
import { parseActivityDigest, type DayActivityDigest } from "@/lib/activity-digest";

/**
 * One private document per day, apart from `private/plan.json`, so the Mac's
 * five-minute sync never races a timer click. The last write for a day wins:
 * only the Mac writes, and each write is a whole recomputed day.
 */
export type ActivityDigestStore = {
  read(day: string): Promise<DayActivityDigest | null>;
  write(digest: DayActivityDigest): Promise<void>;
};

const blobPathname = (day: string) => `private/activity/${day}.json`;

export function createBlobActivityDigestStore(blob = { get, put }): ActivityDigestStore {
  return {
    async read(day) {
      const result = await blob.get(blobPathname(day), { access: "private", useCache: false, headers: { "accept-encoding": "identity" } });
      if (!result) return null;
      if (result.statusCode !== 200) throw new Error("Activity digest read failed");
      return parseActivityDigest(await new Response(result.stream).json());
    },
    async write(digest) {
      await blob.put(blobPathname(digest.day), JSON.stringify(digest), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        cacheControlMaxAge: 60,
      });
    },
  };
}

/** Files in the gitignored data root. A write lands whole, so a page load never reads half a day. */
export function createFileActivityDigestStore(dir: string): ActivityDigestStore {
  const file = (day: string) => path.join(dir, `${day}.json`);
  return {
    async read(day) {
      try {
        return parseActivityDigest(JSON.parse(await readFile(file(day), "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async write(digest) {
      await mkdir(dir, { recursive: true });
      const temp = `${file(digest.day)}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(digest));
      await rename(temp, file(digest.day));
    },
  };
}

/** Blob when configured, as for the plan. On Vercel, missing credentials throw. */
export function defaultActivityDigestStore(): ActivityDigestStore {
  if (process.env.BLOB_READ_WRITE_TOKEN) return createBlobActivityDigestStore();
  if (process.env.VERCEL) throw new Error("Activity storage is not configured");
  return createFileActivityDigestStore(path.join(process.env.WORK_LIVE_DATA_DIR || path.join(process.cwd(), ".work-live"), "activity"));
}

/** A day's digest for the page or the review prompt, or null. Never throws: the digest is context, not a dependency. */
export async function readActivityDigest(day: string): Promise<DayActivityDigest | null> {
  try {
    return await defaultActivityDigestStore().read(day);
  } catch (error) {
    console.warn("[activity] digest read failed", day, (error as Error).message);
    return null;
  }
}
