import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { del, get, put } from "@vercel/blob";

/**
 * Holds one day's recording only until the Mac has transcribed it. The browser can't
 * reach the Mac directly, and a phone never could, so this is the hand-off between
 * them. Private, one file per day, and deleted as soon as the Mac reports back.
 */
export type VoiceAudioStore = {
  save(day: string, audio: Buffer): Promise<void>;
  read(day: string): Promise<Buffer | null>;
  remove(day: string): Promise<void>;
};

function blobStore(): VoiceAudioStore {
  const pathname = (day: string) => `private/voice/${day}.wav`;
  return {
    async save(day, audio) {
      await put(pathname(day), audio, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "audio/wav",
      });
    },
    async read(day) {
      const result = await get(pathname(day), {
        access: "private",
        useCache: false,
      });
      if (!result || result.statusCode !== 200) return null;
      return Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    async remove(day) {
      await del(pathname(day));
    },
  };
}

function fileStore(folder: string): VoiceAudioStore {
  const file = (day: string) => path.join(folder, `${day}.wav`);
  return {
    async save(day, audio) {
      await mkdir(folder, { recursive: true });
      await writeFile(file(day), audio);
    },
    async read(day) {
      return readFile(file(day)).catch(() => null);
    },
    async remove(day) {
      await rm(file(day), { force: true });
    },
  };
}

/** Same rule as the plan: Blob when configured, a gitignored folder otherwise, never a lost file on Vercel. */
export function defaultVoiceAudioStore(): VoiceAudioStore {
  if (process.env.BLOB_READ_WRITE_TOKEN) return blobStore();
  if (process.env.VERCEL) throw new Error("Voice storage is not configured");
  return fileStore(
    path.join(
      process.env.WORK_LIVE_DATA_DIR || path.join(process.cwd(), ".work-live"),
      "voice",
    ),
  );
}
