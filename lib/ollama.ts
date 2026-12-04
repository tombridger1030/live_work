import { getOptionalEnv } from "@/lib/env";

// The local Ollama model the voice worker uses (agent/voice/worker.py), so
// nothing sent to it leaves the Mac. `TALLY_OLLAMA` moves the server and
// `TALLY_PLAN_MODEL` picks the model; otherwise the first installed one runs.

const TAGS_TIMEOUT_MS = 5_000;

export type OllamaChat = {
  system: string;
  user: string;
  /** `"json"`, or a JSON schema the reply must match. */
  format: "json" | Record<string, unknown>;
  timeoutMs: number;
};

export type Ollama = {
  model: string;
  /** The reply's text. Throws on a failed call. */
  chat(request: OllamaChat): Promise<string>;
};

/** Connects to the local model, or null when the server is down or has no usable model. Never throws. */
export async function connectOllama(fetchImpl: typeof fetch = fetch): Promise<Ollama | null> {
  const base = (getOptionalEnv("TALLY_OLLAMA") || "http://127.0.0.1:11434").replace(/\/$/, "");
  let models: string[];
  try {
    const response = await fetchImpl(`${base}/api/tags`, { signal: AbortSignal.timeout(TAGS_TIMEOUT_MS) });
    if (!response.ok) return null;
    models = (((await response.json()) as { models?: { name?: unknown }[] }).models ?? [])
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === "string");
  } catch {
    return null;
  }
  const named = getOptionalEnv("TALLY_PLAN_MODEL");
  const model = named ? (models.includes(named) ? named : null) : models[0] ?? null;
  if (!model) return null;
  return {
    model,
    async chat({ system, user, format, timeoutMs }) {
      const response = await fetchImpl(`${base}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          stream: false,
          format,
          think: false,
          options: { temperature: 0 },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const content = ((await response.json()) as { message?: { content?: unknown } }).message?.content;
      if (typeof content !== "string") throw new Error("Ollama answered without text");
      return content;
    },
  };
}
