import { getOptionalEnv } from "@/lib/env";

/**
 * Drafts tomorrow from a typed evening note with the local Ollama model the voice
 * worker uses (agent/voice/worker.py), so nothing leaves the Mac. Returns the model's
 * raw text for `buildVoiceReview` to validate, or null when no model is installed or
 * the call fails, so the note itself always saves.
 */

const TAGS_TIMEOUT_MS = 5_000;
const CHAT_TIMEOUT_MS = 120_000;

function ollamaBase(): string {
  return (getOptionalEnv("TALLY_OLLAMA") || "http://127.0.0.1:11434").replace(/\/$/, "");
}

/** The model named in TALLY_PLAN_MODEL if installed, else the first installed one. */
async function plannerModel(base: string): Promise<string | null> {
  const response = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(TAGS_TIMEOUT_MS) });
  if (!response.ok) return null;
  const models = (((await response.json()) as { models?: { name?: unknown }[] }).models ?? [])
    .map((model) => model.name)
    .filter((name): name is string => typeof name === "string");
  const named = getOptionalEnv("TALLY_PLAN_MODEL");
  if (named) return models.includes(named) ? named : null;
  return models[0] ?? null;
}

export async function draftReview(prompt: string, note: string): Promise<string | null> {
  const base = ollamaBase();
  try {
    const model = await plannerModel(base);
    if (!model) return null;
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: "json",
        think: false,
        options: { temperature: 0 },
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: note },
        ],
      }),
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const content = ((await response.json()) as { message?: { content?: unknown } }).message?.content;
    return typeof content === "string" ? content : null;
  } catch (error) {
    console.warn("[review] couldn't draft tomorrow", (error as Error).message);
    return null;
  }
}
