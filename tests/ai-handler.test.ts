// SPDX-License-Identifier: AGPL-3.0-or-later

// メンションから返信までの一連の流れ (src/ai/mod.ts)。
// Discord は偽のメッセージ、モデルは fetch のモックで置き換える。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TextChannel } from 'discord.js';

process.env['AI_PROVIDER'] = 'openai';
process.env['OPENAI_API_KEY'] = 'test-key';
const { handleMessage } = await import('../src/ai/mod.ts');
const { getAIStatus } = await import('../src/ai/sessions.ts');
const { DISCORD_USER_ID } = await import('../src/clients.ts');

type Incoming = Parameters<typeof handleMessage>[0];
type Body = { messages: Array<{ role: string, content: unknown, tool_calls?: unknown[] }>, tools?: Array<{ function: { name: string } }> };

const sse = (...deltas: object[]) => new Response(
  deltas.map(d => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`).join('') + 'data: [DONE]\n\n',
);

/** モデルの応答を順番に返す。モデル以外への fetch (カタログ、Wikipedia) には空の JSON を返す */
const mockModel = (t: { mock: { method: Function } }, ...responses: Array<() => Response>) => {
  const bodies: Body[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ query: { search: [] } }), { headers: { 'content-type': 'application/json' } });
    }
    bodies.push(JSON.parse(String(init!.body)));
    return responses[Math.min(bodies.length, responses.length) - 1]!();
  });
  return bodies;
};

/** 送られたもの (リプライ、通常の投稿、削除) を記録するチャンネル */
const fakeChannel = (id: string) => {
  const outbox: Array<{ kind: 'reply' | 'send' | 'edit' | 'delete', text?: string }> = [];
  let nextId = 5000;
  const sent = (text: string) => ({
    id: String(nextId++),
    edit: async (next: string | { content: string }) => { outbox.push({ kind: 'edit', text: typeof next === 'string' ? next : next.content }); },
    delete: async () => { outbox.push({ kind: 'delete', text }); },
  });
  const channel = Object.assign(Object.create(TextChannel.prototype), {
    id,
    name: 'general',
    sendTyping: async () => {},
    send: async (text: string) => { outbox.push({ kind: 'send', text }); return sent(text); },
    messages: { fetch: async () => new Map() },
  });
  return { channel, outbox, sent };
};

let messageId = 1000;
const fakeMessage = (place: ReturnType<typeof fakeChannel>, content: string, authorId = 'user-1') => ({
  id: String(messageId++),
  content,
  channelId: place.channel.id,
  channel: place.channel,
  guild: { id: 'guild-1', name: 'Guild' },
  author: { id: authorId, bot: false, displayName: 'User', username: 'user' },
  member: null,
  mentions: { users: new Map(content.includes(`<@${DISCORD_USER_ID}>`) ? [[DISCORD_USER_ID, {}]] : []) },
  reference: null,
  messageSnapshots: new Map(),
  attachments: new Map(),
  embeds: [],
  createdAt: new Date(0),
  createdTimestamp: 0,
  url: 'https://discord.com/channels/guild-1/1/1',
  reply: async (text: string) => { place.outbox.push({ kind: 'reply', text }); return place.sent(text); },
}) as unknown as Incoming;

const mention = `<@${DISCORD_USER_ID}>`;

test('メンションに返信し、最初の 1 通はリプライでフッターが付く', async t => {
  const bodies = mockModel(t, () => sse({ content: 'こんにちは' }));
  const place = fakeChannel('ch-reply');
  await handleMessage(fakeMessage(place, `${mention} やあ`));

  assert.deepEqual(place.outbox, [{ kind: 'reply', text: 'こんにちは\n-# model: gpt-4o-mini' }]);
  const [system, user] = bodies[0]!.messages;
  assert.equal(system!.role, 'system');
  assert.match(String(system!.content), /瑞稀\(mizuki\)/);
  assert.match(String(system!.content), /サーバーは "Guild"、チャンネルは "general"/);
  assert.match(String(user!.content), /User \(user, user-1\): <@\d+> やあ/);
});

test('メンションも名前も無い発言、ボットの発言には反応しない', async t => {
  const bodies = mockModel(t, () => sse({ content: 'x' }));
  const place = fakeChannel('ch-ignore');
  await handleMessage(fakeMessage(place, 'ただの雑談'));
  const fromBot = fakeMessage(place, `${mention} やあ`);
  (fromBot.author as { bot: boolean }).bot = true;
  await handleMessage(fromBot);
  assert.equal(bodies.length, 0);
  assert.deepEqual(place.outbox, []);
});

test('同じ人の続きの発言は同じ会話になり、clear で破棄される', async t => {
  const bodies = mockModel(t, () => sse({ content: '返事' }));
  const place = fakeChannel('ch-conversation');
  await handleMessage(fakeMessage(place, `${mention} 一つ目`));
  await handleMessage(fakeMessage(place, `${mention} 二つ目`));
  assert.deepEqual(bodies[1]!.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.ok(getAIStatus().sessions.some(s => s.key === 'ch-conversation:user-1'));

  // 別の人は別の会話
  await handleMessage(fakeMessage(place, `${mention} 別の人`, 'user-2'));
  assert.deepEqual(bodies[2]!.messages.map(m => m.role), ['system', 'user']);

  await handleMessage(fakeMessage(place, `${mention} clear`));
  assert.equal(place.outbox.at(-1)!.text, 'chat context destroyed.');
  assert.ok(!getAIStatus().sessions.some(s => s.key === 'ch-conversation:user-1'));
  await handleMessage(fakeMessage(place, `${mention} 三つ目`));
  assert.deepEqual(bodies[3]!.messages.map(m => m.role), ['system', 'user']);
});

test('ツールの進捗は 1 通で見せて返信の前に消し、回数をフッターに出す', async t => {
  mockModel(t,
    () => sse({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'wikipedia_search', arguments: JSON.stringify({ query: 'x', $explain: '調べる' }) } }] }),
    () => sse({ content: '分かった' }),
  );
  const place = fakeChannel('ch-tools');
  await handleMessage(fakeMessage(place, `${mention} 調べて`));
  assert.deepEqual(place.outbox, [
    { kind: 'send', text: '-# 調べる (`wikipedia_search`)...' },
    { kind: 'delete', text: '-# 調べる (`wikipedia_search`)...' },
    { kind: 'reply', text: '分かった\n-# model: gpt-4o-mini (`wikipedia_search`: 1)' },
  ]);
});

test('モデルのエラーは返信に出し、その会話は破棄する', async t => {
  let fail = true;
  const bodies = mockModel(t, () => (fail ? new Response('boom', { status: 400 }) : sse({ content: 'ok' })));
  const place = fakeChannel('ch-error');
  await handleMessage(fakeMessage(place, `${mention} 一つ目`));
  assert.match(place.outbox[0]!.text!, /^ERROR:\n```json\n[\s\S]*400[\s\S]*-# model: gpt-4o-mini$/);
  assert.ok(!getAIStatus().sessions.some(s => s.key === 'ch-error:user-1'));

  fail = false;
  await handleMessage(fakeMessage(place, `${mention} 二つ目`));
  assert.deepEqual(bodies.at(-1)!.messages.map(m => m.role), ['system', 'user']);
});

test('長い返信は分割し、2 通目以降は通常の投稿にする', async t => {
  const long = Array.from({ length: 80 }, (_, i) => `${i} 行目の本文です。`.repeat(3)).join('\n');
  mockModel(t, () => sse({ content: long }));
  const place = fakeChannel('ch-long');
  await handleMessage(fakeMessage(place, `${mention} 長く`));
  assert.ok(place.outbox.length >= 2);
  assert.deepEqual(place.outbox.map(o => o.kind), ['reply', ...place.outbox.slice(1).map(() => 'send')]);
  for (const o of place.outbox) assert.ok(o.text!.length <= 1500);
  assert.match(place.outbox.at(-1)!.text!, /-# model: gpt-4o-mini$/);
});
