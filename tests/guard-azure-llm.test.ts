import assert from 'node:assert/strict';
import test from 'node:test';
import { route, extract } from '../src/modules/guard-assistant/language';

test('Azure routes and extracts with separate prompts and preserves legacy API versions', async (t) => {
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  delete process.env.GUARD_LLM_PROVIDER;
  const root = 'https://example.openai.azure.com';
  process.env.HLGAI_LLM_URL = root;
  process.env.HLGAI_LLM_API_KEY = 'dummy';
  process.env.HLGAI_LLM_MODEL = 'guard';
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const content = JSON.stringify(
      calls.length === 1
        ? { action: 'invalid' }
        : calls.length === 2
          ? { action: 'delivery' }
          : {
              changes: [{ field: 'flat', value: '302', evidence: '302' }],
              switchTask: false,
            },
    );
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content } }],
    });
  });
  const sample = 'delivery for flat 302';
  assert.equal(await route(sample), 'delivery');
  const legacy = root + '/openai/deployments/guard/chat/completions?api-version=2024-10-21';
  process.env.HLGAI_LLM_URL = legacy;
  assert.deepEqual(await extract('delivery', sample, ''), { flat: '302' });
  assert.deepEqual(
    calls.map((c) => c.url),
    [root + '/openai/v1/chat/completions', root + '/openai/v1/chat/completions', legacy],
  );
  for (const [i, { init }] of calls.entries()) {
    assert.deepEqual(init.headers, {
      'Content-Type': 'application/json',
      'api-key': 'dummy',
    });
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'guard');
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.response_format.type, 'json_object');
    const input = JSON.parse(body.messages[1].content);
    assert.equal(Boolean(input.availableActions), i < 2);
    assert.equal(Boolean(input.definition), i === 2);
  }
  process.env.HLGAI_LLM_URL = 'http://example.invalid';
  await assert.rejects(route(sample), { code: 'ASSISTANT_UNAVAILABLE' });
  process.env.HLGAI_LLM_URL = root + '/openai/v1/';
  delete process.env.HLGAI_LLM_API_KEY;
  await assert.rejects(route(sample), { code: 'ASSISTANT_UNAVAILABLE' });
  assert.equal(calls.length, 3);
});
