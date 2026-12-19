// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネル: チャンネルの一覧と、ブラックリストの切り替え。
///
/// ブラックリストは、親 (スレッドなら親チャンネル、チャンネルならカテゴリ) の単位で登録する。
/// この挙動は動いている環境が前提にしているので、変えないこと。

import { ChannelType, type Client } from 'discord.js';
import { discord, fluxer } from '../clients.ts';
import { config, saveConfig } from '../config.ts';
import type { ApiRequest } from './http.ts';

const blacklist = (): string[] => config.blacklistedChannels ?? [];

/** 親 (スレッドなら親チャンネル、チャンネルならカテゴリ) が登録されていても、ブラックリスト扱いにする */
const isBlacklisted = (channel: { id: string, parentId?: string | null }): boolean =>
  blacklist().includes(channel.id) || (!!channel.parentId && blacklist().includes(channel.parentId));

interface ChannelRow {
  id: string,
  name: string,
  platform: string,
  position?: number,
  blacklisted: boolean,
}

/** サーバーのテキストチャンネルとスレッドを、表示順に「サーバー / カテゴリ / チャンネル」の名前で並べる */
export const listChannels = async (client: Client, platform: string): Promise<ChannelRow[]> => {
  const rows: ChannelRow[] = [];
  for (const guild of client.guilds.cache.values()) {
    const categories = new Map(guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory).map(c => [c.id, c.name]));
    const categoryOf = (parentId: string | null | undefined): string => {
      const name = parentId ? categories.get(parentId) : undefined;
      return name ? `${name} / ` : '';
    };

    const all = [...guild.channels.cache.values()].filter(c => c.isTextBased());
    const channels = all
      .filter(c => !c.isThread())
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));
    for (const c of channels) {
      rows.push({ id: c.id, name: `${guild.name} / ${categoryOf(c.parentId)}${c.name}`, platform, position: c.rawPosition ?? 0, blacklisted: isBlacklisted(c) });
    }

    // スレッドは、親チャンネルの名前を付けて並べる (キャッシュにある、アーカイブされていないもの)
    for (const t of all.filter(c => c.isThread())) {
      const parent = t.parent ?? (t.parentId ? await client.channels.fetch(t.parentId).catch(() => null) : null);
      const parentName = parent !== null && 'name' in parent ? parent.name : (t.parentId ?? '?');
      const category = parent !== null && 'parentId' in parent ? categoryOf(parent.parentId) : '';
      rows.push({ id: t.id, name: `${guild.name} / ${category}#${parentName} / ${t.name}`, platform, position: 0, blacklisted: isBlacklisted(t) });
    }
  }
  return rows;
};

/**
 * ブラックリストに登録する ID。親があれば親を登録する。
 * スレッドなら親チャンネル、カテゴリに入っているチャンネルならカテゴリが登録されるので、
 * カテゴリに入っているチャンネルは、カテゴリごと切り替わる。
 */
const blacklistTarget = (channelId: string): string => {
  for (const client of [discord, fluxer]) {
    for (const guild of client.guilds.cache.values()) {
      const channel = guild.channels.cache.get(channelId);
      if (channel?.parentId) return channel.parentId;
    }
  }
  return channelId;
};

export const setBlacklist = async (request: ApiRequest): Promise<unknown> => {
  const { channelId, blacklisted } = await request.body<{ channelId: string, blacklisted: boolean }>();
  const target = blacklistTarget(channelId);
  config.blacklistedChannels = blacklisted
    ? [...new Set([...blacklist(), target])]
    : blacklist().filter(id => id !== target);
  saveConfig();
  return { ok: true };
};
