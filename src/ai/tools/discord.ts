// SPDX-License-Identifier: AGPL-3.0-or-later

/// Discord / Fluxer のメッセージを読むツールが共通で使うもの
/// (URL の解釈、チャンネルの解決、読んでよいチャンネルかの判定、モデルに渡す形)。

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
  parent?: { name?: string } | null,
  guildId?: string,
  guild?: { id?: string },
  isTextBased?(): boolean,
  permissionsFor?(user: unknown): { has(permission: string): boolean } | null,
  messages: {
    fetch(options: string): Promise<Message<boolean>>,
    fetch(options: Record<string, unknown>): Promise<Map<string, Message<boolean>>>,
  },
}

/** サーバーのうち、チャンネルを探すのに使う部分 (スレッドのキャッシュが無いクライアントもある) */
export interface GuildLike {
  id: string,
  channels: { cache: { values(): Iterable<ChannelLike> } },
  threads?: { cache?: { values(): Iterable<ChannelLike> } },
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

/** サーバーのチャンネルとスレッド */
export const channelsOf = (guild: GuildLike | null | undefined): { channels: ChannelLike[], threads: ChannelLike[] } => ({
  channels: [...(guild?.channels?.cache?.values?.() ?? [])],
  threads: [...(guild?.threads?.cache?.values?.() ?? [])],
});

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

/** チャンネル名の候補 (曖昧一致のエラーに添える) */
export const channelNameCandidates = (guild: GuildLike | null | undefined, wanted: string, limit = 5): string[] => {
  const needle = wanted.toLowerCase().replace(/^#/, '').trim();
  const { channels, threads } = channelsOf(guild);
  const scored = [...channels, ...threads]
    .map(c => String(c.name ?? ''))
    .map(name => {
      const lower = name.toLowerCase();
      let score = 0;
      if (lower === needle) score = 5;
      else if (lower.startsWith(needle) || needle.startsWith(lower)) score = 4;
      else if (lower.includes(needle) || needle.includes(lower)) score = 3;
      else {
        // 1 文字違い (taken-gen → taken-general) を拾う
        let common = 0;
        for (let i = 0; i < Math.min(lower.length, needle.length) && lower[i] === needle[i]; i++) common++;
        score = common >= 3 ? 1 : 0;
      }
      return { name, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return [...new Set(scored.map(x => `#${x.name}`))].slice(0, limit);
};

/**
 * チャンネルの指定を解決する。`<#id>` / ID / URL / `#名前` / 名前 (曖昧一致) のどれでも受ける。
 *
 * モデルはチャンネル名しか持っていないことが多いので、名前でも引けるようにしてある。
 * 見つからないときは候補を返す (「パースに失敗しました」だけだと何を直せばいいか分からない)。
 */
export const resolveChannel = async (
  { msg }: MessageContext,
  value: string,
): Promise<{ channel: ChannelLike } | { error: AIToolError }> => {
  const raw = String(value ?? '').trim();
  const mention = /<#(\d+)>/.exec(raw);
  const parsed = parseMessageUrl(raw);
  const id = mention?.[1] ?? parsed?.channelId ?? (/^\d+$/.test(raw) ? raw : undefined);

  if (id !== undefined) {
    // URL のホストから引くクライアントを選ぶが、駄目なら目の前のクライアントでも試す
    const clients = [clientForUrl(raw, msg.client as Client<boolean>), msg.client as Client<boolean>];
    for (const client of [...new Set(clients)]) {
      try {
        const fetched = await client.channels.fetch(id);
        if (fetched !== null && fetched?.isTextBased()) return { channel: fetched as unknown as ChannelLike };
      } catch { /* 次のクライアントで試す */ }
    }
    return { error: { error: `チャンネル ${id} を取得できませんでした` } };
  }

  const wanted = raw.replace(/^#/, '').trim().toLowerCase();
  if (wanted === '') return { error: { error: 'チャンネル名が空です' } };
  const guild = msg.guild as unknown as GuildLike | null;
  if (guild === null) return { error: { error: 'サーバー外ではチャンネル名で指定できません (URL か ID を使ってください)' } };

  const { channels, threads } = channelsOf(guild);
  const pool = [...channels, ...threads].filter(c => typeof c?.isTextBased === 'function' && c.isTextBased());
  // bot が読めるチャンネルを優先する (名前は合っているのに権限が無い、を避ける)
  const readable = (c: ChannelLike): boolean => {
    try {
      const perms = c?.permissionsFor?.(msg.client.user);
      return perms == null ? true : perms.has('ViewChannel');
    } catch {
      return true;
    }
  };
  const ordered = [...pool.filter(readable), ...pool.filter(c => !readable(c))];
  const byName = (test: (name: string) => boolean) => ordered.find(c => test(String(c.name ?? '').toLowerCase()));
  const channel = byName(n => n === wanted)
    ?? byName(n => n.replace(/[-_ ]/g, '') === wanted.replace(/[-_ ]/g, ''))
    ?? byName(n => n.startsWith(wanted))
    ?? byName(n => n.includes(wanted));
  if (channel !== undefined) {
    if (!readable(channel)) {
      return {
        error: {
          error: `チャンネル「${raw}」を読む権限がありません`,
          candidates: [`#${channel.name ?? ''}`],
        },
      };
    }
    return { channel };
  }

  const candidates = channelNameCandidates(guild, wanted);
  return {
    error: {
      error: `チャンネル「${raw}」が見つかりません。#名前・ID・URL のどれでも指定できます`
        + (candidates.length > 0 ? `。近い候補: ${candidates.join(', ')}` : ''),
      ...(candidates.length > 0 ? { candidates } : {}),
    },
  };
};
