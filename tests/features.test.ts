// SPDX-License-Identifier: AGPL-3.0-or-later

// サーバーログ (src/logging/mod.ts) と安価 (src/anka.ts)。

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Client, WebhookClient } from 'discord.js';
import { getAnkas, setupAnka } from '../src/anka.ts';
import { discord } from '../src/clients.ts';
import { setupLogging } from '../src/logging/mod.ts';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
};

/** ログを記録する webhook と、イベントを流せるクライアント */
const logger = (ignoreBots: boolean) => {
  const client = new EventEmitter();
  const embeds: any[] = [];
  const webhook = { id: 'log-wh', send: async (options: { embeds: unknown[] }) => { embeds.push(...options.embeds); } };
  setupLogging({ client: client as Client, guildId: 'g1', webhook: webhook as unknown as WebhookClient, footerText: 'Guild', ignoreBots });
  return { client, embeds };
};

const posted = (content: string, extra: object = {}) => ({
  guildId: 'g1',
  channelId: 'c1',
  content,
  url: 'https://discord.com/channels/g1/c1/1',
  author: { id: 'u1', username: 'tako', bot: false, avatarURL: () => null },
  member: null,
  ...extra,
});

test('削除と編集を記録し、本文が変わらない更新と別サーバーは記録しない', async () => {
  const { client, embeds } = logger(true);
  client.emit('messageDelete', posted('消した'));
  client.emit('messageUpdate', posted('前'), posted('後'));
  client.emit('messageUpdate', posted('同じ'), posted('同じ'));
  client.emit('messageDelete', posted('よそ', { guildId: 'other' }));
  await settle();

  assert.equal(embeds.length, 2);
  assert.match(embeds[0].description, /Message sent by <@u1> deleted in <#c1>\.\*\*\n消した$/);
  assert.deepEqual(embeds[0].footer, { text: 'Guild' });
  assert.deepEqual(embeds[0].author, { name: 'tako', icon_url: undefined });
  assert.match(embeds[1].description, /edited in <#c1>/);
  assert.deepEqual(embeds[1].fields.map((f: { value: string }) => f.value), ['```md\n前\n```', '```md\n後\n```']);
});

test('ボットの発言は、設定したときだけ記録から外す', async () => {
  const bot = { author: { id: 'b1', username: 'bot', bot: true, avatarURL: () => null } };
  const ignoring = logger(true);
  const logging = logger(false);
  for (const { client } of [ignoring, logging]) client.emit('messageDelete', posted('x', bot));
  await settle();
  assert.equal(ignoring.embeds.length, 0);
  assert.equal(logging.embeds.length, 1);
});

test('参加と退出を記録する', async () => {
  const { client, embeds } = logger(true);
  const member = { guild: { id: 'g1' }, user: { id: 'u1', displayName: 'たこ', username: 'tako', avatarURL: () => null } };
  client.emit('guildMemberAdd', member);
  client.emit('guildMemberRemove', member);
  await settle();
  assert.deepEqual(embeds.map(e => e.description), [
    ':airplane_arriving: <@u1> joined Guild',
    ':airplane_departure: <@u1> left Guild',
  ]);
  assert.equal(embeds[0].author.name, 'たこ (tako)');
});

test('安価は、指定した番目の投稿に当たる', async () => {
  setupAnka();
  const replies: string[] = [];
  let id = 0;
  const post = async (content: string, authorId: string, channelId = 'anka-ch') => {
    const m = {
      id: String(++id),
      content,
      channelId,
      url: `https://discord.com/channels/g1/${channelId}/${id}`,
      author: { id: authorId, bot: false },
      reply: async (text: string) => { replies.push(text); },
    };
    discord.emit('messageCreate', m as never);
    await settle();
  };

  await post('>>2 お題', 'asker');
  assert.deepEqual(getAnkas().map(a => [a.target, a.count]), [[2, 0]]);
  await post('一人目', 'a');
  await post('別のチャンネル', 'x', 'elsewhere');
  assert.deepEqual(replies, []);
  // 一覧のコマンド自体は数えない
  await post('=anka', 'a');
  assert.equal(replies.pop(), '>>2 (1/2) https://discord.com/channels/g1/anka-ch/1');
  await post('二人目', 'b');
  assert.deepEqual(replies, ['安価されました\n[>>2](https://discord.com/channels/g1/anka-ch/1) <@asker>\n']);
  assert.deepEqual(getAnkas(), []);
});
