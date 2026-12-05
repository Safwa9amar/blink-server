// Shared bits of the "photo in, JSON out" AI scans (POS repair receipt scan, POS invoice scan):
// the configured provider's OpenAI-compatible client, a vision-capable model, JSON extraction.
import { buildProvider, getAiConfig } from "./ai-settings";

/** The first `{ ... }` object found in an LLM answer, or null. */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export interface VisionClient {
  client: ReturnType<NonNullable<ReturnType<typeof buildProvider>["getClient"]>>;
  model: string;
}

/**
 * Blink's configured AI provider with a model that can read images, or null when the provider
 * has no OpenAI-style client / no model. The admin's chat model may be text-only, so OpenRouter
 * defaults to a vision-capable one; `modelOverride` (an env var) wins.
 */
export async function getVisionClient(modelOverride?: string | null): Promise<VisionClient | null> {
  try {
    const cfg = await getAiConfig();
    const provider = buildProvider(cfg);
    if (!provider.getClient) return null;
    const client = provider.getClient();
    const model =
      modelOverride ||
      (cfg.provider === "openrouter" ? "google/gemini-2.5-flash" : (cfg.model ?? (await provider.resolveModel?.(undefined))));
    if (!model) return null;
    return { client, model };
  } catch {
    return null;
  }
}
