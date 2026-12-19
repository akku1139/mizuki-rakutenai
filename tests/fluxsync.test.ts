// SPDX-License-Identifier: AGPL-3.0-or-later

// Discord ⇔ Fluxer の転送 (src/fluxsync/mod.ts)。
// Fluxer 側は webhook への fetch、Discord 側は WebhookClient をモックして確かめる。

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Collection, WebhookClient } from 'discord.js';

// 同期の設定は ./data から読むので、作業用のディレクトリに用意してから読み込む
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mizuki-fluxsync-'));
process.chdir(dir);
await fs.mkdir('data');
await fs.writeFile('data/fluxersync_discord.json', JSON.stringify({ d1: { whID: 'wh-d', whToken: 'tok-d', targetChannelID: 'f1' } }));
await fs.writeFile('data/fluxersync_fluxer.json', JSON.stringify({ f1: { whID: 'wh-f', whToken: 'tok-f', targetChannelID: 'd1' } }));

const { discord, fluxer } = await import('../src/clients.ts');
const { getSyncPairs, setupFluxSync } = await import('../src/fluxsync/mod.ts');
const { saveWhMap, whMapDiscord, whMapFluxer } = await import('../src/fluxsync/state.ts');
setupFluxSync();

after(() => fs.rm(dir, { recursive: true, force: true }));

/** ハンドラは投げっぱなしで動くので、落ち着くまで待つ */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
};

const fakeMessage = (id: string, channelId: string, content: string, authorId = 'user-1') => ({
  id,
  channelId,
  content,
  partial: false,
  author: { id: authorId, bot: false, displayName: 'たこ', avatarURL: () => 'https://cdn/avatar.png' },
  member: null,
  reference: null,
  embeds: [],
  attachments: new Collection(),
  stickers: new Collection(),
  tts: false,
});

/** Fluxer の webhook への呼び出しを記録する */
const mockFluxer = (t: { mock: { method: Function } }, respond: (url: string, init: RequestInit) => Response = () => Response.json({ id: 'fluxer-msg' })) => {
  const calls: Array<{ method: string, url: string, payload?: any }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const payload = init.body instanceof FormData ? JSON.parse(String(init.body.get('payload_json')))
      : typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? 'GET', url, ...(payload !== undefined ? { payload } : {}) });
    return respond(url, init);
  });
  return calls;
};

test('同期の設定を読み込み、保存できる', async () => {
  assert.deepEqual(getSyncPairs(), [{ discordChannelId: 'd1', fluxerChannelId: 'f1' }]);
  await saveWhMap();
  assert.deepEqual(JSON.parse(await fs.readFile('data/fluxersync_discord.json', 'utf8')), whMapDiscord);
  assert.deepEqual(JSON.parse(await fs.readFile('data/fluxersync_fluxer.json', 'utf8')), whMapFluxer);
});

test('Discord の投稿・編集・削除は、Fluxer 側の webhook に送られる', async t => {
  const calls = mockFluxer(t);
  discord.emit('messageCreate', fakeMessage('m1', 'd1', 'やあ') as never);
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.fluxer.app/webhooks/wh-f/tok-f?wait=true');
  assert.equal(calls[0]!.method, 'POST');
  assert.deepEqual(
    { username: calls[0]!.payload.username, content: calls[0]!.payload.content, mentions: calls[0]!.payload.allowed_mentions },
    { username: 'たこ#Discord', content: 'やあ', mentions: { parse: [] } },
  );

  discord.emit('messageUpdate', fakeMessage('m1', 'd1', 'やあ') as never, fakeMessage('m1', 'd1', 'やあ (編集)') as never);
  await settle();
  assert.deepEqual(
    { method: calls[1]!.method, url: calls[1]!.url, content: calls[1]!.payload.content },
    { method: 'PATCH', url: 'https://api.fluxer.app/webhooks/wh-f/tok-f/messages/fluxer-msg', content: 'やあ (編集)' },
  );

  discord.emit('messageDelete', fakeMessage('m1', 'd1', 'やあ (編集)') as never);
  await settle();
  assert.deepEqual({ method: calls[2]!.method, url: calls[2]!.url }, { method: 'DELETE', url: 'https://api.fluxer.app/webhooks/wh-f/tok-f/messages/fluxer-msg' });

  // 消したあとの編集は、もう対応が無いので送らない
  discord.emit('messageUpdate', fakeMessage('m1', 'd1', 'x') as never, fakeMessage('m1', 'd1', 'y') as never);
  await settle();
  assert.equal(calls.length, 3);
});

test('同期していないチャンネルと、同期用 webhook 自身の投稿は転送しない', async t => {
  const calls = mockFluxer(t);
  discord.emit('messageCreate', fakeMessage('m2', 'other', 'やあ') as never);
  discord.emit('messageCreate', fakeMessage('m3', 'd1', '転送されてきた投稿', 'wh-d') as never);
  await settle();
  assert.equal(calls.length, 0);
});

test('Fluxer の投稿は Discord の webhook で投稿し直し、編集と削除も追う', async t => {
  const sent: any[] = [];
  const edited: any[] = [];
  const deleted: string[] = [];
  t.mock.method(WebhookClient.prototype, 'send', async function (this: WebhookClient, options: unknown) {
    sent.push({ webhook: this.id, options });
    return { id: 'discord-msg' };
  });
  t.mock.method(WebhookClient.prototype, 'editMessage', async (id: string, options: unknown) => { edited.push({ id, options }); });
  t.mock.method(WebhookClient.prototype, 'deleteMessage', async (id: string) => { deleted.push(id); });

  fluxer.emit('messageCreate', fakeMessage('f-1', 'f1', 'Fluxer から') as never);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].webhook, 'wh-d');
  assert.deepEqual(
    { username: sent[0].options.username, content: sent[0].options.content, mentions: sent[0].options.allowedMentions },
    { username: 'たこ#Fluxer', content: 'Fluxer から', mentions: { parse: [] } },
  );

  fluxer.emit('messageUpdate', fakeMessage('f-1', 'f1', 'Fluxer から') as never, fakeMessage('f-1', 'f1', '直した') as never);
  await settle();
  assert.deepEqual(edited.map(e => [e.id, e.options.content]), [['discord-msg', '直した']]);

  // Discord 側で、転送された投稿 (webhook の投稿) に embed が付いて更新イベントが来ても、Fluxer には送り返さない
  const calls = mockFluxer(t);
  discord.emit('messageUpdate', fakeMessage('discord-msg', 'd1', 'Fluxer から', 'wh-d') as never, fakeMessage('discord-msg', 'd1', '直した', 'wh-d') as never);
  await settle();
  assert.equal(calls.length, 0);

  fluxer.emit('messageDelete', fakeMessage('f-1', 'f1', '直した') as never);
  await settle();
  assert.deepEqual(deleted, ['discord-msg']);
});

test('Fluxer 側が失敗しても例外は漏れず、対応も作られない', async t => {
  const calls = mockFluxer(t, () => new Response('bad gateway', { status: 502 }));
  discord.emit('messageCreate', fakeMessage('m9', 'd1', 'やあ') as never);
  await settle();
  discord.emit('messageDelete', fakeMessage('m9', 'd1', 'やあ') as never);
  await settle();
  assert.deepEqual(calls.map(c => c.method), ['POST']);
});
