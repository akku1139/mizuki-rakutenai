// SPDX-License-Identifier: AGPL-3.0-or-later

/// 同期の「片側」(Discord / Fluxer) の形と、両側で共通の本文の変換。
///
/// 転送の流れ (mod.ts) は両方向で同じで、違うのは「相手側の投稿を、この側にどう出すか」だけ。
/// その違いを `Side` に閉じ込める。実装は side-discord.ts と side-fluxer.ts。

import type { Client, Guild, Message, OmitPartialGroupDMChannel, PartialMessage, Snowflake } from 'discord.js';
import type { WebhookLink } from './state.ts';

export type Incoming = OmitPartialGroupDMChannel<Message>;
export type Edited = OmitPartialGroupDMChannel<Message | PartialMessage>;

/** 相手側から来て、この側に出す投稿 */
export interface Outgoing<M extends Edited = Edited> {
  /** 元の投稿 (相手側) */
  m: M,
  /** 出す先のチャンネル */
  channelId: Snowflake,
  /** 出す先のチャンネルの webhook */
  via: WebhookLink,
  /** 返信先の、この側での ID (返信でないか、対応が分からなければ undefined) */
  replyTo: Snowflake | undefined,
}

/** 転送した投稿に付ける、元の投稿者の名前とアイコン */
export interface Sender {
  username: string,
  avatarURL: string | undefined,
}

export interface Side {
  /** ログに出す名前 */
  name: 'discord' | 'fluxer',
  /** 相手側に転送したときに、投稿者名の後ろに付ける名前 */
  label: string,
  client: Client,
  /** この側のチャンネル → その webhook と、同期先 (相手側) のチャンネル */
  links: Record<string, WebhookLink>,
  /**
   * この側のメッセージ ID → 相手側のメッセージ ID (元の投稿と転送した投稿を、両方向に引く)。
   * Lost on restart, and reactions only fire while discord.js still caches the message.
   */
  peerIds: Map<Snowflake, Snowflake>,
  /** 投稿する。出した投稿の ID を返す */
  post(out: Outgoing<Incoming>, sender: Sender): Promise<Snowflake>,
  /** 出してある投稿を書き換える */
  edit(out: Outgoing, id: Snowflake): Promise<void>,
  /** 出してある投稿を消す */
  remove(via: WebhookLink, id: Snowflake): Promise<void>,
  /** `edit` の失敗が「その投稿はもう無い」だったか */
  isGone(e: unknown): boolean,
}

export const guildOfChannel = (c: Client, channelId: Snowflake): Guild | undefined => {
  const ch = c.channels.cache.get(channelId);
  return ch !== undefined && 'guild' in ch ? ch.guild : undefined;
};

export const convertEmojis = (content: string, target: Guild | undefined): string =>
  target === undefined ? content : content.replace(/<a?:([^:\s]+):\d+>/g, (_full, name: string) =>
    target.emojis.cache.find(e => e.name === name)?.toString() ?? `:${name}:`);

/** Sticker IDs are server local, and Discord webhooks cannot send stickers at all. */
export const stickerLinks = (stickers: Message['stickers'] | undefined): string =>
  [...(stickers?.values() ?? [])].map(s => `\n${s.url}`).join('');
