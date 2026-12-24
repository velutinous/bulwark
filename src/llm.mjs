// Thin wrapper around the Anthropic Messages API. `fetchImpl` is injectable.
export async function callModel({ apiKey, model, system, user, fetchImpl = globalThis.fetch, maxTokens = 800 }) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for model calls');
  if (!model) throw new Error('STEWARD_MODEL is required for model calls');
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) throw new Error(`model call failed: ${res.status}`);
  const data = await res.json();
  return data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// Tool-calling variant: returns the full response so the caller can read tool_use blocks.
export async function callModelWithTools({ apiKey, model, system, messages, tools, fetchImpl = globalThis.fetch, maxTokens = 2000 }) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for model calls');
  if (!model) throw new Error('STEWARD_MODEL is required for model calls');
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages, tools }),
  });
  if (!res.ok) throw new Error(`model call failed: ${res.status}`);
  return res.json();
}
