// SPDX-License-Identifier: AGPL-3.0-or-later

/// Discord / Fluxer のメッセージを読むツールが共通で使うもの
/// (URL の解釈、読んでよいチャンネルかの判定、モデルに渡す形)。
/// チャンネルの指定 (名前や ID) の解決は channels.ts。

import type { Client, Message } from 'discord.js';
import { discord, fluxer } from '../../clients.ts';
import { config } from '../../config.ts';
import { describeEmbed, describeMessage } from '../embeds.ts';
import type { AIToolError, MessageContext } from './types.ts';

/** チャンネルとスレッドのうち、ツールが触る部分 */
export interface ChannelLike {
  id: string,
  name?: string,
  parentId?: string | null,
  guildId?: string,
  guild?: { id?: string },
  isTextBased?(): boolean,
  permissionsFor?(user: unknown): { has(permission: string): boolean } | null,
  messages: {
    fetch(options: string): Promise<Message<boolean>>,
    fetch(options: Record<string, unknown>): Promise<Map<string, Message<boolean>>>,
  },
}

/** サーバーのうち、チャンネルを探すのに使う部分 */
export interface GuildLike {
  id: string,
  channels: { cache: { values(): Iterable<ChannelLike> } },
}

/** discord.com/fluxer.app のメッセージURL (またはチャンネルURL) をパースする */
export const parseMessageUrl = (url: string): { guildId?: string, channelId: string, messageId?: string } | undefined => {
  const split = /https:\/\/(?:canary\.|ptb\.)?(?:discord\.com|fluxer\.app)\/channels\/(\d+)\/(\d+)(?:\/(\d+))?/.exec(url);
  if (!split) return undefined;
  return {
    guildId: split[1],
    channelId: split[2]!,
    messageId: split[3],
  };
};

/** URLのホストからどちらのクライアントで取得するか決める */
export const clientForUrl = (url: string, fallback: Client<boolean>): Client<boolean> => {
  if (url.includes('fluxer.app')) return fluxer as Client<boolean>;
  if (url.includes('discord.com')) return discord as Client<boolean>;
  return fallback;
};

/** サーバーのチャンネル。discord.js では、スレッドもこのキャッシュに入っている */
export const channelsOf = (guild: GuildLike | null | undefined): ChannelLike[] =>
  [...(guild?.channels?.cache?.values?.() ?? [])];

/** ブラックリストはチャンネル単位。スレッドは親チャンネルで判定する */
export const isBlacklisted = (channel: { id: string, parentId?: string | null }): boolean => {
  const blacklist = config.blacklistedChannels ?? [];
  return blacklist.includes(channel.id)
    || (channel.parentId !== undefined && channel.parentId !== null && blacklist.includes(channel.parentId));
};

/** 読んではいけないチャンネルならエラーを返す (ブラックリスト、別サーバー) */
export const accessError = (channel: ChannelLike, { msg }: MessageContext): AIToolError | undefined => {
  if (isBlacklisted(channel)) return { error: 'このチャンネルはブラックリストです' };
  const guildId = channel.guildId ?? channel.guild?.id;
  if (msg.guild && guildId && guildId !== msg.guild.id) return { error: '別サーバーのチャンネルにはアクセスできません' };
  return undefined;
};

/** メッセージをAIに渡す形へ整形 */
export const messageForModel = (m: Message<boolean>): Record<string, unknown> => ({
  content: m.content,
  embeds: m.embeds.length > 0 ? m.embeds.map(e => describeEmbed(e.data)).filter(e => e !== undefined) : undefined,
  attachments: m.attachments.size > 0
    ? [...m.attachments.values()].map(a => ({ name: a.name, url: a.url, contentType: a.contentType ?? undefined }))
    : undefined,
  forwarded: m.messageSnapshots.size > 0 ? [...m.messageSnapshots.values()].map(s => describeMessage(s)) : undefined,
  url: m.url,
  timestamp: m.createdAt.toISOString(),
  author: {
    displayName: m.member?.displayName ?? m.author.displayName,
    id: m.author.id,
    globalName: m.author.globalName ?? m.author.displayName,
    username: m.author.username,
    bot: m.author.bot,
  },
  replies: m.reference ? {
    guildId: m.reference.guildId,
    channelId: m.reference.channelId,
    messageId: m.reference.messageId,
    type: m.reference.type,
  } : undefined,
});

/** 読めなかった理由を、モデルが次の手を選べる文面にする */
export const fetchFailure = (channel: ChannelLike, e: unknown): AIToolError => {
  const code = (e as { code?: number }).code;
  const reason = code === 50001 || code === 50013
    ? 'このチャンネルを読む権限がありません (Missing Access)'
    : `メッセージを取得できませんでした (${code ?? (e instanceof Error ? e.message : String(e))})`;
  return {
    error: `#${channel.name ?? channel.id}: ${reason}`,
    hint: '別のチャンネルを指定するか、メッセージの URL を anchor に渡してください。',
  };
};
