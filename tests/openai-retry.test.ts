// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchWithRetry, retryAfterMs } from '../src/ai/openai/retry.ts';
import { OpenAICompatChat } from '../src/ai/openai/session.ts';

test('Retry-After: seconds, dates and invalid values', () => {
  assert.equal(retryAfterMs('1.5', 0), 1500);
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:03 GMT', 1000), 2000);
  assert.equal(retryAfterMs(null, 0), undefined);
  assert.equal(retryAfterMs('invalid', 0), undefined);
  assert.equal(retryAfterMs('-1', 0), undefined);
});

test('429 backs off with jitter, then returns success', async () => {
  const waits: number[] = [];
  let calls = 0;
  const response = await fetchWithRetry(async () => {
    return ++calls < 4 ? new Response('busy', { status: 429 }) : new Response('ok');
  }, { sleep: async ms => { waits.push(ms); }, random: () => 0.5 });
  assert.equal(await response.text(), 'ok');
  assert.deepEqual(waits, [1500, 2500, 4500]);
});

test('server cooldown takes priority; long delays and quota errors are not retried', async () => {
  const waits: number[] = [];
  let calls = 0;
  await fetchWithRetry(async () => ++calls === 1
    ? new Response('busy', { status: 429, headers: { 'Retry-After': '2' } })
    : new Response('ok'), { sleep: async ms => { waits.push(ms); } });
  assert.deepEqual(waits, [2000]);
  for (const response of [
    new Response('busy', { status: 429, headers: { 'Retry-After': '61' } }),
    Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }),
    Response.json({ error: { type: 'billing_hard_limit_reached' } }, { status: 429 }),
    new Response('unauthorized', { status: 401 }),
    new Response('missing', { status: 404 }),
    new Response('bad request', { status: 400 }),
  ]) {
    let requests = 0;
    const result = await fetchWithRetry(async () => { requests++; return response; });
    assert.equal(requests, 1);
    assert.equal(result, response);
    assert.ok(await result.text());
  }
});

test('上流が落ちている (5xx・接続断) ときは短い間隔で再試行する', async () => {
  const waits: number[] = [];
  let calls = 0;
  const response = await fetchWithRetry(async () => {
    calls++;
    return calls < 3 ? new Response('down', { status: 503 }) : new Response('ok');
  }, { sleep: async ms => { waits.push(ms); }, random: () => 0 });
  assert.equal(response.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [250, 500], '429 より短い間隔で待つ');

  // 接続断も同じ扱い
  let attempts = 0;
  const recovered = await fetchWithRetry(async () => {
    attempts++;
    if (attempts < 2) throw new Error('network');
    return new Response('ok');
  }, { sleep: async () => {}, random: () => 0 });
  assert.equal(recovered.status, 200);
  assert.equal(attempts, 2);
});

test('上流が落ちたままなら諦める (回数は 429 と同じ)', async () => {
  let calls = 0;
  const response = await fetchWithRetry(async () => {
    calls++;
    return new Response('down', { status: 500 });
  }, { sleep: async () => {}, random: () => 0 });
  assert.equal(calls, 4);
  assert.equal(response.status, 500);
  assert.equal(await response.text(), 'down');

  // 接続断が続くときは最後の例外を投げる
  let attempts = 0;
  await assert.rejects(fetchWithRetry(async () => {
    attempts++;
    throw new Error('network');
  }, { sleep: async () => {}, random: () => 0 }), /network/);
  assert.equal(attempts, 4);
});

test('ゲートウェイの描画失敗 (400) は 1 回だけ再試行する', async () => {
  const renderError = () => new Response(JSON.stringify({ error: { message: 'The request could not be rendered into a prompt for this model.' } }), { status: 400 });
  let calls = 0;
  const waits: number[] = [];
  const recovered = await fetchWithRetry(async () => {
    calls++;
    return calls === 1 ? renderError() : new Response('ok');
  }, { sleep: async ms => { waits.push(ms); }, random: () => 0 });
  assert.equal(recovered.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [250]);

  // 2 回続いたら諦める (同じ本文を何度も送らない)
  let attempts = 0;
  const stillBroken = await fetchWithRetry(async () => {
    attempts++;
    return renderError();
  }, { sleep: async () => {}, random: () => 0 });
  assert.equal(attempts, 2);
  assert.equal(stillBroken.status, 400);

  // 描画失敗以外の 400 は再試行しない
  let plain = 0;
  const bad = await fetchWithRetry(async () => {
    plain++;
    return new Response(JSON.stringify({ error: { message: 'invalid parameter' } }), { status: 400 });
  }, { sleep: async () => {}, random: () => 0 });
  assert.equal(plain, 1);
  assert.equal(bad.status, 400);
});

test('429 during tool follow-up retries the same request without executing the tool twice', async t => {
  const bodies: string[] = [];
  let executions = 0;
  const sse = (delta: object) => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    // モデルカタログ (models.dev / プロバイダの /models) は数えない
    if (!String(url).endsWith('/chat/completions')) return new Response('nope', { status: 404 });
    bodies.push(String(init.body));
    if (bodies.length === 1) return sse({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{}' } }] });
    if (bodies.length === 2) return new Response('busy', { status: 429, headers: { 'Retry-After': '0' } });
    return sse({ content: 'finished' });
  });
  const chat = new OpenAICompatChat({ baseUrl: 'https://unused.invalid/v1', apiKey: 'test', model: 'test' }, {
    definitions: [{ type: 'function', function: { name: 'lookup' } }],
    execute: async () => { executions++; return [true, { result: 'found' }]; },
  });
  const events = [];
  for await (const event of chat.sendMessage({ contents: [{ type: 'text', text: 'hello' }] })) events.push(event);
  assert.equal(executions, 1);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[1], bodies[2]);
  assert.equal(events.filter(e => e.type === 'tool-call-detail').length, 1);
  assert.ok(events.some(e => e.type === 'text-delta' && e.text === 'finished'));
});

/** 429 は ratelimit.ts の設定で待って再送し、他のエラーは即座に返る */
