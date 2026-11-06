import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { get, list, put } from "@vercel/blob";
import { isValidDayKey } from "@/lib/time";

/**
 * The day films the Mac makes, kept so the owner can watch and download them in Tally.
 * Private and owner-only: Tally's pages are public, the films are not. One file per
 * day and shape; a rebuilt day replaces its film.
 *
 * Example: `save("2026-11-05", "16x9", mp4)` then `days()` → `["2026-11-05"]`.
 */
export type FilmShape = "16x9" | "9x16";
export const FILM_SHAPES: readonly FilmShape[] = ["16x9", "9x16"];

/** A day film is about 15 seconds at a capped bitrate, well under Vercel's 4.5 MB request limit. */
export const MAX_FILM_BYTES = 4_400_000;

export function isFilmShape(value: unknown): value is FilmShape {
  return value === "16x9" || value === "9x16";
}

export type FilmStore = {
  save(day: string, shape: FilmShape, film: Buffer): Promise<void>;
  /** Null when that day has no film in that shape. */
  read(day: string, shape: FilmShape): Promise<Buffer | null>;
  /** Days with a 16:9 film, newest first. */
  days(): Promise<string[]>;
};

const PREFIX = "private/films/";
const fileName = (day: string, shape: FilmShape) => `${day}-${shape}.mp4`;
const NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-16x9\.mp4$/;

function assertDay(day: string): void {
  if (!isValidDayKey(day)) throw new TypeError(`invalid film day: ${day}`);
}

function daysFrom(names: string[]): string[] {
  return names
    .map((name) => NAME_PATTERN.exec(name)?.[1])
    .filter((day): day is string => Boolean(day))
    .sort()
    .reverse();
}

function blobStore(): FilmStore {
  return {
    async save(day, shape, film) {
      assertDay(day);
      await put(PREFIX + fileName(day, shape), film, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "video/mp4",
      });
    },
    async read(day, shape) {
      assertDay(day);
      const result = await get(PREFIX + fileName(day, shape), {
        access: "private",
        useCache: false,
      });
      if (!result || result.statusCode !== 200) return null;
      return Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    async days() {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({ prefix: PREFIX, cursor });
        names.push(
          ...page.blobs.map((blob) => blob.pathname.slice(PREFIX.length)),
        );
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return daysFrom(names);
    },
  };
}

function fileStore(folder: string): FilmStore {
  return {
    async save(day, shape, film) {
      assertDay(day);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, fileName(day, shape)), film);
    },
    async read(day, shape) {
      assertDay(day);
      return readFile(path.join(folder, fileName(day, shape))).catch(
        () => null,
      );
    },
    async days() {
      return daysFrom(await readdir(folder).catch(() => []));
    },
  };
}

/** Same rule as the plan: Blob when configured, a gitignored folder otherwise, never a lost file on Vercel. */
export function defaultFilmStore(): FilmStore {
  if (process.env.BLOB_READ_WRITE_TOKEN) return blobStore();
  if (process.env.VERCEL) throw new Error("Film storage is not configured");
  return fileStore(
    path.join(
      process.env.WORK_LIVE_DATA_DIR || path.join(process.cwd(), ".work-live"),
      "films",
    ),
  );
}

/**
 * The bytes a `Range: bytes=a-b` header asks for, which Safari needs before it will
 * play a video. Null header → the whole file. Returns null when the range can't be
 * served (416). Only single ranges; that's all video players send.
 */
export function byteRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : null;
}
