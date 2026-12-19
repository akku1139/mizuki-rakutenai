// SPDX-License-Identifier: AGPL-3.0-or-later

// Discord で直近のメッセージを一括削除するボット。本体とは別のプロセスとして起動する。
//   node --env-file=.env purge.ts
//
// 起動中は `!purge [メッセージ ID]` を受け付け、直近 3 時間以内のメッセージを消す。

import { Client, Events, GatewayIntentBits, type GuildTextBasedChannel } from 'discord.js';
import process from 'node:process';
import { config, settings } from './src/config.ts';
import { error, log } from './src/log.ts';

const ALLOWED_ROLE_ID = config.purge?.allowedRoleId ?? '1255803402898898964';

/** これより古いメッセージは消さない */
const PURGE_WINDOW_MS = 3 * 60 * 60 * 1000;
/** Discord の一括削除は、14 日より古いメッセージを消せない */
const BULK_DELETE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 100;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once(Events.ClientReady, c => {
  log(`✅ Logged in as ${c.user.tag}`);
});

/**
 * 新しい方から 100 件ずつ取得しながら削除する。
 * `startMessageId` があればそのメッセージより前から、無ければ最新から始める。
 */
const purgeMessages = async (channel: GuildTextBasedChannel, startMessageId: string | undefined): Promise<void> => {
  const now = Date.now();
  const purgeAfter = now - PURGE_WINDOW_MS;
  const deletableAfter = now - BULK_DELETE_WINDOW_MS;

  let lastId = startMessageId;
  let totalDeleted = 0;
  log(`--- 削除開始 (起点ID: ${lastId ?? '最新'}) ---`);

  for (;;) {
    const fetched = await channel.messages.fetch({ limit: BATCH_SIZE, ...(lastId ? { before: lastId } : {}) });
    if (fetched.size === 0) {
      log('取得できるメッセージがなくなりました。');
      break;
    }

    const targets = fetched.filter(msg => msg.createdTimestamp > purgeAfter && msg.createdTimestamp > deletableAfter);
    if (targets.size > 0) {
      const deleted = await channel.bulkDelete(targets, true);
      totalDeleted += deleted.size;
      log(`${deleted.size} 件削除（累計: ${totalDeleted}）`);
    }

    // 取得した中に境界より古いメッセージがあれば、それより過去を追う必要は無い
    if (fetched.some(msg => msg.createdTimestamp <= purgeAfter || msg.createdTimestamp <= deletableAfter)) {
      log('境界線（3時間前または14日前）に到達しました。');
      break;
    }

    lastId = fetched.lastKey();
    // 100件未満ならこれ以上メッセージはない
    if (fetched.size < BATCH_SIZE) break;
    // レートリミット回避
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  log(`--- 完了: 合計 ${totalDeleted} 件を削除しました ---`);
};

client.on(Events.MessageCreate, async message => {
  if (message.author.bot || !message.inGuild()) return;
  // コマンド形式: !purge [message_id]
  if (!message.content.startsWith('!purge')) return;
  if (!message.member?.roles.cache.has(ALLOWED_ROLE_ID)) {
    await message.reply('このコマンドを実行する権限がありません。');
    return;
  }
  try {
    await purgeMessages(message.channel, message.content.split(' ')[1] || undefined);
  } catch (e) {
    error('削除中にエラーが発生しました:', e);
  }
});

const token = settings.discord.token();
if (!token) {
  error('DISCORD_TOKEN environment variable is missing.');
  process.exit(1);
}

client.login(token);
