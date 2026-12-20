import { config } from './config.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export class LlmUnavailable extends Error {}

/** Minimal OpenAI-compatible chat call. Configure with LLM_BASE_URL / LLM_MODEL / LLM_API_KEY. */
export async function chat(
  messages: ChatMessage[],
  opts: { temperature?: number; maxTokens?: number; model?: string } = {},
): Promise<string> {
  const { baseUrl, apiKey, timeoutMs, reasoningTokens } = config.llm;
  const model = opts.model || config.llm.model;
  if (!baseUrl || !model) throw new LlmUnavailable('LLM not configured (set LLM_BASE_URL and LLM_MODEL)');

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model,
        messages,
        temperature: opts.temperature ?? 0.9,
        max_tokens: (opts.maxTokens ?? 400) + reasoningTokens,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new LlmUnavailable(`LLM request failed: ${(e as Error).message}`);
  }
  if (!res.ok) throw new LlmUnavailable(`LLM returned HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
  const text = json.choices?.[0]?.message?.content?.trim();
  if (!text) {
    const hitLimit = json.choices?.[0]?.finish_reason === 'length';
    throw new LlmUnavailable(
      hitLimit ? 'LLM ran out of tokens before answering (raise LLM_REASONING_TOKENS)' : 'LLM returned an empty reply',
    );
  }
  return text;
}
