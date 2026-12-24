import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callModelWithTools } from '../src/llm.mjs';

test('callModelWithTools sends tools and returns the full response', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ content: [{ type: 'tool_use', id: 'x', name: 'abstain', input: { reason: 'r' } }] }) };
  };
  const res = await callModelWithTools({
    apiKey: 'k', model: 'm', system: 's', messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'abstain' }], fetchImpl,
  });
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers['x-api-key'], 'k');
  assert.deepEqual(sent.body.tools, [{ name: 'abstain' }]);
  assert.equal(res.content[0].type, 'tool_use');
});

test('callModelWithTools surfaces HTTP failures', async () => {
  const fetchImpl = async () => ({ ok: false, status: 529 });
  await assert.rejects(() => callModelWithTools({ apiKey: 'k', model: 'm', system: 's', messages: [], tools: [], fetchImpl }), /529/);
});
