// SPDX-License-Identifier: AGPL-3.0-or-later

/// Bridges channels between Discord and Fluxer via webhooks.
///
/// 同期する 2 つのチャンネルそれぞれに webhook を作り、相手側の投稿をその webhook で
/// 投稿し直す。編集・削除・リアクションは、メモリ上のメッセージ ID の対応表で追う。
///
/// 転送の流れは両方向で同じなので、ここには方向によらない形で 1 回だけ書く
/// (`from` 側で起きたことを `to` 側に反映する)。プラットフォームごとの出し方の違いは
/// `Side` (sides.ts) が持ち、実装は side-discord.ts と side-fluxer.ts にある。

import type { MessageReaction, PartialMessageReaction, PartialUser, Snowflake, TextChannel, User as DiscordUser } from 'discord.js';
import { discord } from '../clients.ts';
import { settings } from '../config.ts';
import { error, log } from '../log.ts';
import { discordSide } from './side-discord.ts';
import { fluxerSide } from './side-fluxer.ts';
import type { Edited, Incoming, Side } from './sides.ts';
import { saveWhMap, whMapDiscord, whMapFluxer, type WebhookLink } from './state.ts';

// TODO:
// m.type === MessageType.UserJoin

/** 対応表に持つメッセージの数 (各方向) */
const MAX_LINKED_MESSAGES = 5000;

/** 元の投稿 (`from` 側) と転送した投稿 (`to` 側) の対応を覚える */
const linkMessages = (from: Side, fromId: Snowflake, to: Side, toId: Snowflake): void => {
  from.peerIds.set(fromId, toId);
  to.peerIds.set(toId, fromId);
  for (const ids of [from.peerIds, to.peerIds]) {
    if (ids.size <= MAX_LINKED_MESSAGES) continue;
    const oldest = ids.keys().next();
    if (!oldest.done) ids.delete(oldest.value);
  }
};

const unlinkMessages = (from: Side, fromId: Snowflake, to: Side, toId: Snowflake): void => {
  from.peerIds.delete(fromId);
  to.peerIds.delete(toId);
};

/**
 * 転送先を引く。
 * 同期していないチャンネルの投稿と、同期用の webhook 自身の投稿 (転送されてきたもの) は対象外。
 */
const routeOf = (
  from: Side,
  to: Side,
  m: { channelId: Snowflake, author?: { id: Snowflake } | null },
): { channelId: Snowflake, via: WebhookLink } | undefined => {
  const link = from.links[m.channelId];
  if (!link || m.author?.id === link.whID) return undefined;
  const via = to.links[link.targetChannelID];
  if (!via) {
    error('fluxsync: no webhook for the linked channel', link.targetChannelID);
    return undefined;
  }
  return { channelId: link.targetChannelID, via };
};

/** 返信先の、`to` 側での ID */
const replyTargetOf = (from: Side, m: Edited): Snowflake | undefined =>
  from.peerIds.get(m.reference?.messageId ?? '');

/** `from` 側の投稿を `to` 側に出す */
const forward = async (from: Side, to: Side, m: Incoming): Promise<void> => {
  const route = routeOf(from, to, m);
  if (route === undefined) return;
  log(`sending a message to ${to.name}:`, m.id);
  const id = await to.post({ m, ...route, replyTo: replyTargetOf(from, m) }, {
    username: `${m.member?.nickname ?? m.author.displayName}#${from.label}`,
    avatarURL: m.member?.avatarURL() ?? m.author.avatarURL() ?? void 0,
  });
  linkMessages(from, m.id, to, id);
};

/** 編集イベントの新しい方は中身が欠けていることがあるので、取り直す (取れなければそのまま使う) */
const complete = async (m: Edited): Promise<Edited> =>
  (m.partial ? await m.fetch().catch(() => m) as Edited : m);

/** `from` 側の編集を、`to` 側に出してある投稿に反映する */
const forwardEdit = async (from: Side, to: Side, updated: Edited): Promise<void> => {
  const m = await complete(updated);
  const peerId = from.peerIds.get(m.id);
  const route = routeOf(from, to, m);
  if (peerId === undefined || route === undefined) return;
  try {
    await to.edit({ m, ...route, replyTo: replyTargetOf(from, m) }, peerId);
  } catch (e) {
    // 転送先が消されていたら、対応を忘れる
    if (to.isGone(e)) unlinkMessages(from, m.id, to, peerId);
    throw e;
  }
};

/**
 * `from` 側の削除を `to` 側に反映する。
 * 対応は必ず忘れる。相手側を消すのは、元の投稿が消されたときだけ
 * (転送された投稿が消されても、相手側の元の投稿は webhook では消せない)。
 */
const forwardDelete = async (from: Side, to: Side, m: Edited): Promise<void> => {
  const peerId = from.peerIds.get(m.id);
  if (peerId === undefined) return;
  unlinkMessages(from, m.id, to, peerId);
  const route = routeOf(from, to, m);
  if (route === undefined) return;
  await to.remove(route.via, peerId);
};

/** `from` 側のリアクションの付け外しを、`to` 側の対応する投稿に反映する */
const forwardReaction = async (from: Side, to: Side, r: MessageReaction | PartialMessageReaction, u: DiscordUser | PartialUser, remove: boolean): Promise<void> => {
  // Our own mirrored reaction is in the count too.
  if (u.bot || (remove && (r.count ?? 0) - (r.me ? 1 : 0) > 0)) return;
  const targetId = from.peerIds.get(r.message.id);
  const link = from.links[r.message.channelId];
  if (targetId === undefined || !link) return;
  const ch = await to.client.channels.fetch(link.targetChannelID);
  if (!ch?.isTextBased()) return;
  const msg = await ch.messages.fetch(targetId);
  const emoji = r.emoji.id === null ? r.emoji.name : msg.guild?.emojis.cache.find(e => e.name === r.emoji.name);
  if (!emoji) return;
  if (remove) await msg.reactions.cache.get(typeof emoji === 'string' ? emoji : emoji.id)?.users.remove();
  else await msg.react(emoji);
};

/** `=syncsetup <Discord のチャンネル ID>`: このチャンネルと Discord のチャンネルを同期する */
const setupSync = async (m: Incoming): Promise<void> => {
  const distCh = m.content.split(' ')[1] ?? '';
  // webhookを作る前に同期先を確かめ、失敗時に片側だけwebhookが残らないようにする
  const dist = /^\d+$/.test(distCh) ? await discord.channels.fetch(distCh).catch(() => null) : null;
  if (dist === null || !dist.isTextBased() || !('createWebhook' in dist)) {
    await m.reply('usage: `=syncsetup <Discord text channel ID>`');
    return;
  }
  const whSrc = await (m.channel as TextChannel).createWebhook({ name: 'Fluxer Sync' });
  const whDist = await (dist as TextChannel).createWebhook({ name: 'Fluxer Sync' });
  whMapFluxer[m.channelId] = { whID: whSrc.id, whToken: whSrc.token, targetChannelID: distCh };
  whMapDiscord[distCh] = { whID: whDist.id, whToken: whDist.token, targetChannelID: m.channelId };
  await saveWhMap();
  await m.reply(`link channel between https://discord.com/channels/${settings.discord.guildId()}/${distCh} and https://fluxer.app/channels/${settings.fluxer.guildId()}/${m.channelId}`);
};

const isSetupCommand = (m: Incoming): boolean =>
  m.author.id === settings.fluxsync.setupAllowedUserId() && (m.content === '=syncsetup' || m.content.startsWith('=syncsetup '));

export const getSyncPairs = (): Array<{ discordChannelId: string, fluxerChannelId: string }> =>
  Object.entries(whMapDiscord).map(([discordChannelId, link]) => ({
    discordChannelId,
    fluxerChannelId: link.targetChannelID,
  }));

/** 転送の失敗で bot を止めない (ログに残して続ける) */
const guarded = <A extends unknown[]>(what: string, handler: (...args: A) => Promise<void>) =>
  (...args: A): void => void handler(...args).catch(e => error(`fluxsync: failed to ${what}:`, e));

/**
 * `from` 側で起きたことを `to` 側に反映するハンドラを登録する。
 * `intercept` が true を返した投稿は、転送しない (コマンドとして処理済み)。
 */
const mirror = (from: Side, to: Side, intercept: (m: Incoming) => Promise<boolean> = async () => false): void => {
  from.client.on('messageCreate', guarded(`send a message to ${to.name}`, async m => {
    if (!await intercept(m)) await forward(from, to, m);
  }));
  from.client.on('messageUpdate', guarded(`edit a message on ${to.name}`, (_old, updated) => forwardEdit(from, to, updated)));
  from.client.on('messageDelete', guarded(`delete a message on ${to.name}`, m => forwardDelete(from, to, m)));
  from.client.on('messageReactionAdd', guarded('mirror a reaction', (r, u) => forwardReaction(from, to, r, u, false)));
  from.client.on('messageReactionRemove', guarded('mirror a reaction', (r, u) => forwardReaction(from, to, r, u, true)));
};

export const setupFluxSync = (): void => {
  mirror(discordSide, fluxerSide);
  // 設定コマンドは Fluxer の、まだ同期していないチャンネルでだけ受け付ける
  mirror(fluxerSide, discordSide, async m => {
    if (whMapFluxer[m.channelId] || !isSetupCommand(m)) return false;
    await setupSync(m);
    return true;
  });
};
