// SPDX-License-Identifier: AGPL-3.0-or-later

/// Discord の検索 API (`GET /guilds/{id}/messages/search`) の呼び出し。
///
/// 検索はこの API だけで行う。使えないときは例外を投げる (自前で遡るフォールバックは持たない —
/// 最新しか見ていないのに網羅したと誤解させるため)。

import { SnowflakeUtil } from 'discord.js';
import type { MessageContext } from '../types.ts';
import type { SearchQuery } from './types.ts';

/** 検索 API が 1 回に返す件数 */
const PAGE_SIZE = 25;
/** 検索 API が受け付ける offset の上限 */
export const MAX_OFFSET = 9_975;
/** 索引がまだ無いときに返るエラーコード */
const INDEX_NOT_READY = 110_000;

/** 検索で使える has: の値 (公式検索の has に対応) */
const SEARCH_HAS_TYPES = new Set(['image', 'sound', 'video', 'file', 'sticker', 'embed', 'link', 'poll', 'snapshot']);

/** 検索 API が返すメッセージのうち、使う部分 */
export interface ApiMessage {
  id: string,
  channel_id?: string,
  guild_id?: string,
  content?: string,
  timestamp?: string,
  author?: { id?: string, username?: string },
  attachments?: Array<{ filename?: string, url?: string }>,
}

interface SearchPage {
  messages?: ApiMessage[][],
  total_results?: number,
  code?: number,
  retry_after?: number,
}

interface ApiRequest {
  content: string | undefined,
  query: SearchQuery,
  channelIds: string[],
  authorIds: string[],
  limit: number,
  offset: number,
}

/**
 * 公式の検索 (GET /guilds/{id}/messages/search)。
 * bot からも使える (要 READ_MESSAGE_HISTORY、MESSAGE_CONTENT intent の制限は受ける)。
 * 索引がまだ無いときは 202 と `retry_after` が返るので、指定された分だけ待って 1 回だけやり直す。
 */
export const searchViaApi = async (
  { msg }: MessageContext,
  { content, query, channelIds, authorIds, limit, offset: startOffset }: ApiRequest,
): Promise<{ messages: ApiMessage[], total: number }> => {
  const guild = msg.guild!;
  const base: Record<string, unknown> = {
    content,
    channel_id: channelIds.length > 0 ? channelIds : [msg.channelId],
    ...(authorIds.length > 0 ? { author_id: authorIds } : {}),
    ...(query.mentions.length > 0 ? { mentions: query.mentions } : {}),
    ...(query.pinned === true ? { pinned: true } : {}),
    ...(query.has.length > 0 ? { has: query.has.filter(h => SEARCH_HAS_TYPES.has(h)) } : {}),
    ...(query.after !== undefined ? { min_id: SnowflakeUtil.generate({ timestamp: query.after }).toString() } : {}),
    ...(query.before !== undefined ? { max_id: SnowflakeUtil.generate({ timestamp: query.before }).toString() } : {}),
    sort_by: 'timestamp',
    sort_order: query.sort === 'old' ? 'asc' : 'desc',
    include_nsfw: ('nsfw' in msg.channel ? Boolean((msg.channel as { nsfw?: boolean }).nsfw) : false),
  };

  const collected: ApiMessage[] = [];
  let total = 0;
  let offset = Math.max(0, Math.min(Math.trunc(startOffset), MAX_OFFSET));
  let retried = false;
  while (collected.length < limit && offset <= MAX_OFFSET) {
    const page = await msg.client.rest.get(`/guilds/${guild.id}/messages/search`, {
      query: new URLSearchParams(
        Object.entries({ ...base, limit: Math.min(PAGE_SIZE, limit - collected.length), offset })
          .filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))
          .flatMap(([k, v]) => (Array.isArray(v) ? v.map(item => [k, String(item)]) : [[k, String(v)]])) as Array<[string, string]>,
      ),
    }) as SearchPage;

    // 索引がまだ無い (202)
    if (page?.code === INDEX_NOT_READY || (page?.retry_after !== undefined && page?.messages === undefined)) {
      if (retried) throw new Error('検索の索引がまだ準備できていません。少し待ってからもう一度試してください');
      retried = true;
      const wait = Math.min(Math.max(Number(page.retry_after ?? 1), 0), 5) * 1000;
      await new Promise(resolve => setTimeout(resolve, wait));
      continue;
    }
    const rows = (page?.messages ?? []).flat();
    total = Number(page?.total_results ?? rows.length);
    if (rows.length === 0) break;
    for (const m of rows) if (!collected.some(c => c.id === m.id)) collected.push(m);
    if (rows.length < PAGE_SIZE) break;
    offset += rows.length;
  }
  return { messages: collected, total };
};

export const timestampOf = (m: ApiMessage): number => {
  const at = Date.parse(String(m.timestamp ?? ''));
  return Number.isNaN(at) ? 0 : at;
};
