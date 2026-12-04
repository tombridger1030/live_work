import { connectOllama } from "@/lib/ollama";

/**
 * Drafts tomorrow from a typed evening note with the local Ollama model, so
 * nothing leaves the Mac. Returns the model's raw text for `buildVoiceReview`
 * to validate, or null when no model is installed or the call fails, so the
 * note itself always saves.
 */

const CHAT_TIMEOUT_MS = 120_000;

export async function draftReview(prompt: string, note: string): Promise<string | null> {
  try {
    const ollama = await connectOllama();
    if (!ollama) return null;
    return await ollama.chat({ system: prompt, user: note, format: "json", timeoutMs: CHAT_TIMEOUT_MS });
  } catch (error) {
    console.warn("[review] couldn't draft tomorrow", (error as Error).message);
    return null;
  }
}
