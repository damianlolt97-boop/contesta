// Streaming client for any OpenAI-compatible chat completions API (Gemini, Nebius Token Factory, ...).
// Yields { type: 'text', text } chunks as they arrive, then one { type: 'done', toolCalls, text }.

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export function makeLlm({
  baseUrl, apiKey, model, fallbackModel, reasoningEffort, temperature = 0.4, fetchImpl = fetch, retryDelayMs = 400,
}) {
  // Tries the main model, then (on overload/rate-limit) the fallback model. Phone callers can't wait,
  // so there is exactly one quick retry per model, never a long backoff.
  async function open(messages, tools, signal) {
    const models = [model, fallbackModel].filter(Boolean);
    let lastErr;
    for (const m of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = { model: m, messages, tools, temperature, stream: true };
        // Only the main model gets the reasoning setting (e.g. Gemini's full model rejects "none").
        if (reasoningEffort && m === model) body.reasoning_effort = reasoningEffort;
        const res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
        if (res.ok && res.body) return res;
        const text = await res.text().catch(() => '');
        lastErr = new Error(`LLM HTTP ${res.status} (${m}): ${text.slice(0, 300)}`);
        if (!RETRYABLE.has(res.status)) throw lastErr;
        if (attempt === 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    throw lastErr;
  }

  return async function* chat(messages, { tools, signal } = {}) {
    if (!baseUrl || !apiKey || !model) throw new Error('LLM not configured (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL)');
    const res = await open(messages, tools, signal);

    const toolCalls = [];
    let text = '';
    let buf = '';
    const decoder = new TextDecoder();

    const handle = (payload) => {
      if (payload === '[DONE]') return [];
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        return [];
      }
      const delta = json.choices?.[0]?.delta || {};
      const out = [];
      if (delta.content) {
        text += delta.content;
        out.push({ type: 'text', text: delta.content });
      }
      for (const tc of delta.tool_calls || []) {
        // Some providers omit "index" and send each call whole; fall back to position by id.
        let i = tc.index;
        if (i === undefined) {
          i = toolCalls.findIndex((x) => x.id && x.id === tc.id);
          if (i < 0) i = toolCalls.length;
        }
        toolCalls[i] ||= { id: tc.id || `call_${i}`, name: '', arguments: '' };
        if (tc.id) toolCalls[i].id = tc.id;
        if (tc.function?.name) toolCalls[i].name += tc.function.name;
        if (tc.function?.arguments) toolCalls[i].arguments += tc.function.arguments;
        // Gemini thinking models attach a thought_signature here that must be sent back unchanged.
        if (tc.extra_content) toolCalls[i].extra_content = { ...(toolCalls[i].extra_content || {}), ...tc.extra_content };
      }
      return out;
    };

    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        for (const ev of handle(line.slice(5).trim())) yield ev;
      }
    }
    if (buf.trim().startsWith('data:')) for (const ev of handle(buf.trim().slice(5).trim())) yield ev;

    yield {
      type: 'done',
      text,
      toolCalls: toolCalls.filter(Boolean).map((c) => {
        let args = {};
        try {
          args = c.arguments ? JSON.parse(c.arguments) : {};
        } catch {
          args = {};
        }
        return { id: c.id, name: c.name, args, rawArguments: c.arguments || '{}', extra_content: c.extra_content };
      }),
    };
  };
}
