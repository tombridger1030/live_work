import { getOptionalEnv } from "@/lib/env";

/**
 * Drafts tomorrow from a typed evening note with a hosted, OpenAI-compatible model.
 * Returns the model's raw text for `buildVoiceReview` to validate, or null when no
 * key is set or the call fails, so the note itself always saves.
 */

const TIMEOUT_MS = 15_000;
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash";
const DEFAULT_QWEN_BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
const DEFAULT_QWEN_MODEL = "qwen3.6-flash";

type Provider = { apiKey: string; baseURL: string; model: string; headers: Record<string, string> };

/** OpenRouter first, then Qwen, with the same keys and base URL overrides as vision. */
function reviewProvider(): Provider | null {
  const openRouterKey = getOptionalEnv("OPENROUTER_KEY") || getOptionalEnv("OPENROUTER_API_KEY");
  if (openRouterKey) {
    return {
      apiKey: openRouterKey,
      baseURL: getOptionalEnv("WORK_LIVE_OPENROUTER_BASE_URL") || DEFAULT_OPENROUTER_BASE_URL,
      model: getOptionalEnv("REVIEW_MODEL") || DEFAULT_OPENROUTER_MODEL,
      headers: { "HTTP-Referer": getOptionalEnv("WORK_LIVE_PUBLIC_URL") || "https://tally-focus.vercel.app", "X-Title": "work-live" },
    };
  }
  const qwenKey = getOptionalEnv("DASHSCOPE_API_KEY") || getOptionalEnv("QWEN_API_KEY");
  if (qwenKey) {
    return {
      apiKey: qwenKey,
      baseURL: getOptionalEnv("WORK_LIVE_QWEN_BASE_URL") || getOptionalEnv("DASHSCOPE_BASE_URL") || DEFAULT_QWEN_BASE_URL,
      model: getOptionalEnv("REVIEW_MODEL") || DEFAULT_QWEN_MODEL,
      headers: {},
    };
  }
  return null;
}

export async function draftReview(prompt: string, note: string): Promise<string | null> {
  const provider = reviewProvider();
  if (!provider) return null;
  try {
    const response = await fetch(`${provider.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json", ...provider.headers },
      body: JSON.stringify({
        model: provider.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: note },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : null;
  } catch (error) {
    console.warn("[review] couldn't draft tomorrow", (error as Error).message);
    return null;
  }
}
