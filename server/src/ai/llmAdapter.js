/**
 * Single LLM adapter module. Provider, key, and model come from env.
 * Commentary runs at the lowest priority so it can never starve moderation or Ask.
 */
export function createLlmAdapter(env = {}) {
  const provider = env.LLM_PROVIDER?.toLowerCase() || '';
  const apiKey = env.LLM_API_KEY || '';
  const model = env.LLM_MODEL || '';
  const enabled = Boolean(provider && apiKey && model);

  let highPriorityInFlight = 0;
  let lastCommentaryAt = 0;
  const commentaryMinIntervalMs = 2000;

  async function callProvider({ system, prompt, timeoutMs = 4000, temperature = 0.2 }) {
    if (!enabled) {
      throw new Error('LLM_DISABLED');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      if (provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model
        )}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: system ? { parts: [{ text: system }] } : undefined,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature, maxOutputTokens: 200 },
          }),
        });
        if (!res.ok) throw new Error(`LLM_HTTP_${res.status}`);
        const data = await res.json();
        return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      }

      // OpenAI-compatible chat completions endpoint (openai, groq, openrouter, etc.)
      const endpoint =
        env.LLM_BASE_URL ||
        (provider === 'groq'
          ? 'https://api.groq.com/openai/v1/chat/completions'
          : 'https://api.openai.com/v1/chat/completions');

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature,
          max_tokens: 200,
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: prompt },
          ],
        }),
      });
      if (!res.ok) throw new Error(`LLM_HTTP_${res.status}`);
      const data = await res.json();
      return data?.choices?.[0]?.message?.content?.trim() || '';
    } finally {
      clearTimeout(timer);
    }
  }

  async function generate({
    system,
    prompt,
    priority = 'normal', // 'high' (moderation, ask) | 'low' (commentary)
    timeoutMs = 4000,
    temperature = 0.2,
  }) {
    if (!enabled) {
      throw new Error('LLM_DISABLED');
    }

    if (priority === 'low') {
      if (highPriorityInFlight > 0) {
        throw new Error('LLM_PRIORITY_DEFERRED');
      }
      const now = Date.now();
      if (now - lastCommentaryAt < commentaryMinIntervalMs) {
        throw new Error('LLM_COMMENTARY_THROTTLED');
      }
      lastCommentaryAt = now;
      return callProvider({ system, prompt, timeoutMs, temperature });
    }

    highPriorityInFlight += 1;
    try {
      return await callProvider({ system, prompt, timeoutMs, temperature });
    } finally {
      highPriorityInFlight -= 1;
    }
  }

  return {
    enabled,
    provider,
    model,
    generate,
  };
}
