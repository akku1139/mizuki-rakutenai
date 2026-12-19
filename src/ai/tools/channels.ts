// SPDX-License-Identifier: AGPL-3.0-or-later

/// モデルが書いたチャンネルの指定 (`<#id>` / ID / URL / `#名前` / 名前) を、チャンネルに解決する。

import type { Client } from 'discord.js';
import { channelsOf, clientForUrl, parseMessageUrl, type ChannelLike, type GuildLike } from './discord.ts';
import type { AIToolError, MessageContext } from './types.ts';

/** チャンネル名の候補 (曖昧一致のエラーに添える) */
export const channelNameCandidates = (guild: GuildLike | null | undefined, wanted: string, limit = 5): string[] => {
  const needle = wanted.toLowerCase().replace(/^#/, '').trim();
  const scored = channelsOf(guild)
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

  const pool = channelsOf(guild).filter(c => typeof c?.isTextBased === 'function' && c.isTextBased());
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
