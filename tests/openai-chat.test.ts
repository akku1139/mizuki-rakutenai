// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenAICompatChat } from '../src/ai/openai/session.ts';
import type { AIEvent, ChatContents, ToolSpec } from '../src/ai/types.ts';

type Body = { model: string, stream: boolean, tools?: unknown, messages: Array<{ role: string, content: unknown, tool_calls?: any[], tool_call_id?: string }> };

const config = { baseUrl: 'https://llm.invalid/v1', apiKey: 'secret', model: 'test-model' };

/** An SSE response whose bytes arrive in the given pieces. */
const stream = (...pieces: string[]) => new Response(new ReadableStream({
  start(controller) {
    for (const p of pieces) controller.enqueue(new TextEncoder().encode(p));
    controller.close();
  },
}));
const data = (chunk: object) => `data: ${JSON.stringify(chunk)}\n\n`;
const delta = (d: object) => data({ choices: [{ delta: d }] });
const done = 'data: [DONE]\n\n';

const collect = async (chat: OpenAICompatChat, contents: ChatContents) => {
  const events: AIEvent[] = [];
  for await (const e of chat.sendMessage({ contents })) events.push(e);
  return events;
};
const say = (chat: OpenAICompatChat, text: string) => collect(chat, [{ type: 'text', text }]);

/** Mocks fetch with one handler per request, and records the request bodies. */
const mockFetch = (t: { mock: { method: Function } }, ...responses: Array<() => Response>) => {
  const requests: Array<{ url: string, headers: Record<string, string>, body: Body }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    // SDK は Headers インスタンスを渡してくるので、テストでは素の object に均す
    requests.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: JSON.parse(String(init.body)) });
    const next = responses[Math.min(requests.length, responses.length) - 1]!;
    return next();
  });
  return requests;
};

test('the request carries the model, the key and the system prompt with the server context', async t => {
  const requests = mockFetch(t, () => stream(delta({ content: 'hi' }), done));
  const chat = new OpenAICompatChat(config);
  chat.setSystemPrompt('be nice');
  chat.setServerContext('Guild', 'general');
  await say(chat, 'hello');

  const [req] = requests;
  assert.equal(req!.url, 'https://llm.invalid/v1/chat/completions');
  // Headers は名前を小文字に均す (HTTP のヘッダー名は大文字小文字を区別しない)
  assert.equal(req!.headers['authorization'], 'Bearer secret');
  assert.match(req!.headers['x-opencode-session']!, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(req!.headers['x-opencode-session'], chat.id);
  assert.equal(req!.body.model, 'test-model');
  assert.equal(req!.body.stream, true);
  assert.equal(req!.body.tools, undefined);
  assert.deepEqual(req!.body.messages, [
    { role: 'system', content: 'be nice\nあなたが参加してるサーバーは "Guild"、チャンネルは "general" です。' },
    { role: 'user', content: 'hello' },
  ]);
  assert.equal(chat.label, 'test-model');
});

test('streamed reasoning becomes one reasoning-start then reasoning-deltas, from either field name', async t => {
  mockFetch(t, () => stream(
    delta({ reasoning_content: '考え' }),
    delta({ reasoning: '中' }),
    delta({ content: 'answer' }),
    done,
  ));
  const chat = new OpenAICompatChat(config);
  assert.deepEqual(await say(chat, 'hi'), [
    { type: 'reasoning-start' },
    { type: 'reasoning-delta', text: '考え' },
    { type: 'reasoning-delta', text: '中' },
    { type: 'text-delta', text: 'answer' },
    { type: 'done', messageIds: [chat.id] },
  ]);
});

test('an HTTP error yields an error event and leaves the history as it was', async t => {
  // 400 は再試行しない (5xx は上流の一時障害として再試行するので、ここでは使わない)
  let status = 400;
  const requests = mockFetch(t, () => status === 400 ? new Response('boom', { status }) : stream(delta({ content: 'ok' }), done));
  const chat = new OpenAICompatChat(config);
  const events = await say(chat, 'fails');
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, 'error');
  assert.match((events[0] as { message: string }).message, /400 boom/);

  // 恒久的な失敗 (400) は再試行しない (5xx は ratelimit.ts が再試行する)
  assert.equal(requests.length, 1);

  status = 200;
  await say(chat, 'works');
  assert.deepEqual(requests[1]!.body.messages, [{ role: 'user', content: 'works' }]);
});

test('files become image parts, expanded text, or a note for unreadable formats', async t => {
  const requests = mockFetch(t, () => stream(delta({ content: 'ok' }), done));
  const chat = new OpenAICompatChat(config);
  const image = await chat.uploadFile({ file: new File([new Uint8Array([1, 2])], 'a.png', { type: 'image/png' }), isImage: true });
  const json = await chat.uploadFile({ file: new File(['{"a":1}'], 'a.json', { type: 'application/json' }) });
  const long = await chat.uploadFile({ file: new File(['y'.repeat(20_001)], 'long.txt', { type: 'text/plain' }) });
  const zip = await chat.uploadFile({ file: new File([new Uint8Array([0])], 'a.zip', { type: 'application/zip' }) });

  assert.equal(image.fileUrl, 'data:image/png;base64,AQI=');
  assert.equal(image.isImage, true);
  assert.equal(json.isImage, false);

  await collect(chat, [
    { type: 'text', text: 'see files' },
    ...[image, json, long, zip].map(file => ({ type: 'file' as const, file })),
  ]);
  const content = requests[0]!.body.messages.at(-1)!.content as Array<{ type: string, text?: string, image_url?: { url: string } }>;
  assert.deepEqual(content[0], { type: 'text', text: 'see files' });
  assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQI=' } });
  assert.deepEqual(content[2], { type: 'text', text: '[添付ファイル: a.json]\n{"a":1}' });
  assert.equal(content[3]!.text, `[添付ファイル: long.txt]\n${'y'.repeat(20_000)}\n[添付ファイルの残りは省略されました]`);
  assert.deepEqual(content[4], { type: 'text', text: '[添付ファイル「a.zip」は、このAPI経路では読み取れない形式です]' });
});

test('a tool call is assembled from pieces, run without $explain, and answered before the reply', async t => {
  const calls: Array<{ name: string, args: Record<string, unknown>, meta: unknown }> = [];
  const tools: ToolSpec = {
    definitions: [{ type: 'function', function: { name: 'lookup' } }],
    execute: async (name, args, meta) => {
      calls.push({ name, args, meta });
      return [true, { found: 42 }];
    },
  };
  const requests = mockFetch(t,
    () => stream(
      delta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'look', arguments: '{"q":"x",' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'up', arguments: '"$explain":"searching"}' } }] }),
      done,
    ),
    () => stream(delta({ content: 'answer' }), done),
  );
  const chat = new OpenAICompatChat(config, tools);
  const events: AIEvent[] = [];
  for await (const e of chat.sendMessage({ contents: [{ type: 'text', text: 'q' }], context: { guildId: 'ctx' } })) events.push(e);

  assert.deepEqual(calls, [{ name: 'lookup', args: { q: 'x' }, meta: { guildId: 'ctx' } }]);
  assert.deepEqual(events.filter(e => e.type.startsWith('tool')), [
    { type: 'tool-call-detail', data: { name: 'lookup', description: 'searching', groupId: chat.id } },
    { type: 'tool-result', data: { name: 'lookup', ok: true, value: undefined } },
  ]);
  assert.ok(events.some(e => e.type === 'text-delta' && e.text === 'answer'));

  assert.deepEqual(requests[0]!.body.tools, tools.definitions);
  assert.deepEqual(requests[1]!.body.messages.slice(1), [
    { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x","$explain":"searching"}' } }] },
    { role: 'tool', content: '{"found":42}', tool_call_id: 'call_1' },
  ]);
});

test('a tool call without an ID gets the same generated ID on both sides, and broken arguments run as empty', async t => {
  const seen: Array<Record<string, unknown>> = [];
  const tools: ToolSpec = { definitions: [{}], execute: async (_n, args) => { seen.push(args); return [false, { error: 'nope' }]; } };
  const requests = mockFetch(t,
    () => stream(delta({ tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{broken' } }] }), done),
    () => stream(delta({ content: 'ok' }), done),
  );
  const events = await say(new OpenAICompatChat(config, tools), 'q');

  assert.deepEqual(seen, [{}]);
  assert.ok(events.some(e => e.type === 'tool-result' && !e.data.ok && (e.data.value as { error: string }).error === 'nope'));
  const [assistant, tool] = requests[1]!.body.messages.slice(1);
  assert.match(assistant!.tool_calls![0].id, /^call_/);
  assert.equal(tool!.tool_call_id, assistant!.tool_calls![0].id);
});

test('stopping the reply early closes the connection to the provider', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(delta({ content: 'partial' }))); },
    cancel() { cancelled = true; },
  })));
  const reply = new OpenAICompatChat(config).sendMessage({ contents: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual((await reply.next()).value, { type: 'text-delta', text: 'partial' });
  await reply.return(undefined);
  assert.equal(cancelled, true);
});
