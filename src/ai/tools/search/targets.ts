// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索の対象にするチャンネルを決める (`channels` 引数と `in:` の解決、ブラックリスト)。

import { config } from '../../../config.ts';
import { channelNameCandidates } from '../channels.ts';
import { channelsOf, isBlacklisted, type GuildLike } from '../discord.ts';
import type { AIToolResult } from '../types.ts';

/** 一度に遡るチャンネルの上限 (`all` のとき) */
const SEARCH_MAX_CHANNELS = 12;

export interface SearchTarget {
  id: string,
  name: string,
  parentId?: string | null,
}

/** サーバーのテキストチャンネル (スレッドを含む) */
const textChannelsOf = (guild: GuildLike): SearchTarget[] =>
  channelsOf(guild)
    .filter(ch => typeof ch?.isTextBased !== 'function' || ch.isTextBased())
    .map(ch => ({ id: ch.id, name: `#${ch.name ?? ch.id}`, parentId: ch.parentId }));

/** `in:` の値 (チャンネル ID / #名前 / メッセージやチャンネルの URL) を対象に解決する */
const resolveTargets = (values: readonly string[], guild: GuildLike, fallback: SearchTarget): { targets: SearchTarget[], missing: string[] } => {
  if (values.length === 0) return { targets: [fallback], missing: [] };
  const known = textChannelsOf(guild);
  const byId = new Map(known.map(t => [t.id, t]));
  const byName = new Map<string, SearchTarget[]>();
  for (const t of known) {
    const name = t.name.replace(/^#/, '').toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), t]);
  }
  const targets: SearchTarget[] = [];
  const missing: string[] = [];
  const add = (hits: SearchTarget[], raw: string): void => {
    for (const hit of hits) if (!targets.includes(hit)) targets.push(hit);
    if (hits.length === 0) missing.push(raw);
  };
  for (const raw of values) {
    const value = raw.replace(/[<>]/g, '').trim();
    if (value === '') continue;
    const id = /channels\/\d+\/(\d+)/.exec(value)?.[1] ?? (/^\d{5,}$/.test(value) ? value : undefined);
    if (id !== undefined) {
      const hit = byId.get(id);
      add(hit === undefined ? [] : [hit], raw);
      continue;
    }
    add(byName.get(value.replace(/^#/, '').toLowerCase()) ?? [], raw);
  }
  return { targets, missing };
};

/**
 * 対象のチャンネルを決める。`all` があればサーバー全体 (上限つき)、無ければ指定されたもの、
 * 指定も無ければ現在のチャンネル。`missing` は見つからなかった指定。
 */
export const selectTargets = (requested: readonly string[], guild: GuildLike, current: SearchTarget): { targets: SearchTarget[], missing: string[] } => {
  const everywhere = requested.some(v => v.toLowerCase() === 'all');
  const resolved = everywhere
    ? { targets: textChannelsOf(guild).filter(t => !isBlacklisted(t)).slice(0, SEARCH_MAX_CHANNELS), missing: [] }
    : resolveTargets(requested, guild, current);
  // 名指しされたチャンネルは、そのチャンネル自身が登録されているときだけ外す
  // (親の登録まで見るのは、サーバー全体を対象にしたときだけ)
  const blacklist = config.blacklistedChannels ?? [];
  return { targets: resolved.targets.filter(t => !blacklist.includes(t.id)), missing: resolved.missing };
};

/** 対象が 1 つも無いときのエラー (近い名前の候補を添える) */
export const noTargetsError = (guild: GuildLike, missing: readonly string[]): AIToolResult => {
  const candidates = [...new Set(missing.flatMap(m => channelNameCandidates(guild, m)))].slice(0, 8);
  return [false, {
    error: `対象のチャンネルが見つかりません: ${missing.join(', ') || 'なし'}`
      + (candidates.length > 0 ? `。近い候補: ${candidates.join(', ')}` : '')
      + '。#名前 / ID / URL のどれでも指定できます',
    ...(candidates.length > 0 ? { candidates } : {}),
  }];
};
