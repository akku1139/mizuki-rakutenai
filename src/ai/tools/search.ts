// SPDX-License-Identifier: AGPL-3.0-or-later

/// search_messages: サーバー内のメッセージを検索する。
///
/// Discord の検索 API (`GET /guilds/{id}/messages/search`) だけを使う。API が解釈しない条件
/// (`regex` / `len`) は評価せず、使えなかったことを結果に添える。
/// 使えないときはエラーを返す (自前で遡るフォールバックは持たない — 最新しか見ていないのに
/// 網羅したと誤解させるため)。

import { SnowflakeUtil } from 'discord.js';
import { config } from '../../config.ts';
import { log } from '../../log.ts';
import { channelNameCandidates, channelsOf, isBlacklisted, type GuildLike } from './discord.ts';
import { describeQuery, parseSearchQuery, type SearchQuery } from './search-query.ts';
import { errText, hasMessage, NEEDS_MESSAGE, type AITool, type MessageContext } from './types.ts';

/** 一度に遡るチャンネルの上限 (`all` のとき) */
const SEARCH_MAX_CHANNELS = 12;
/** 検索 API が 1 回に返す件数 */
const PAGE_SIZE = 25;
/** 検索 API が受け付ける offset の上限 */
const MAX_OFFSET = 9_975;
/** 索引がまだ無いときに返るエラーコード */
const INDEX_NOT_READY = 110_000;

/** 検索で使える has: の値 (公式検索の has に対応) */
const SEARCH_HAS_TYPES = new Set(['image', 'sound', 'video', 'file', 'sticker', 'embed', 'link', 'poll', 'snapshot']);

interface SearchTarget {
  id: string,
  name: string,
  parentId?: string | null,
}

/** 検索 API が返すメッセージのうち、使う部分 */
interface ApiMessage {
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

/** from: はユーザー ID でも名前でも書ける。名前はメンバーから引く */
const resolveAuthors = async ({ msg }: MessageContext, names: readonly string[]): Promise<{ ids: string[], unresolved: string[] }> => {
  const members = msg.guild!.members;
  const ids: string[] = [];
  const unresolved: string[] = [];
  for (const from of names) {
    if (/^\d+$/.test(from)) { ids.push(from); continue; }
    const nameMatches = (m: { user: { username: string, globalName: string | null }, displayName: string }) =>
      m.user.username.toLowerCase().includes(from)
      || (m.user.globalName ?? '').toLowerCase().includes(from)
      || m.displayName.toLowerCase().includes(from);
    const cached = [...members.cache.values()].find(nameMatches);
    if (cached !== undefined) { ids.push(cached.id); continue; }
    // キャッシュに無い名前はサーバーに問い合わせる
    try {
      const found = await members.fetch({ query: from, limit: 5 });
      const hit = [...found.values()].find(nameMatches);
      if (hit !== undefined) ids.push(hit.id);
      else unresolved.push(from);
    } catch {
      unresolved.push(from);
    }
  }
  return { ids, unresolved };
};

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
const searchViaApi = async (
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

const timestampOf = (m: ApiMessage): number => {
  const at = Date.parse(String(m.timestamp ?? ''));
  return Number.isNaN(at) ? 0 : at;
};

export const searchMessages: AITool = {
  description: 'サーバー内のメッセージを、Discord の検索と同じ書き方で探す (Discord の検索 API を使う)。'
    + 'query に語と条件をまとめて書ける (例: `from:たこ has:image after:2026-10-01 "デプロイ 失敗" -warn`)。'
    + '使える条件: from: (ユーザー名/ID) in: (#チャンネル名/ID/URL) mentions: (ユーザーID) has: (link/embed/image/file/sticker/poll/reaction) '
    + 'before: after: during: (2026-10-01 / 2026-10 / 7d / 24h) is:pinned len:>100 len:<50 regex:/…/i sort:old。'
    + '`OR` でどちらか、先頭に - で除外、"" でフレーズ。既定は現在のチャンネルだけを新しい順に見る。'
    + 'サーバー全体を見るときは channels: "all"。'
    + '件数が多いときは total と nextOffset が返るので、続きは offset に nextOffset を渡して読む (limit は最大 100)。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '検索語と条件 (上記の書き方)' },
      channels: { type: 'string', description: '対象チャンネル (#名前 / ID / URL をカンマ区切り)。"all" でサーバー全体。省略時は現在のチャンネル' },
      limit: { type: 'number', description: '返す最大件数 (既定 20, 最大 100)' },
      offset: { type: 'number', description: '読み飛ばす件数 (既定 0)。続きは nextOffset を渡す' },
    },
    required: ['query'],
  },
  async execute({ query: rawQuery, channels, limit: rawLimit, offset: rawOffset }, context) {
    if (!hasMessage(context)) return NEEDS_MESSAGE;
    const { msg } = context;
    try {
      if (!msg.guild) return [false, { error: 'サーバー内でのみ使用できます' }];
      if (rawQuery !== undefined && typeof rawQuery !== 'string') {
        return [false, {
          error: `query は文字列で指定してください (受け取ったのは ${Array.isArray(rawQuery) ? '配列' : typeof rawQuery})`,
          hint: '例: { "query": "GMO" } / { "query": "techfish has:image after:7d" }',
        }];
      }
      const guild = msg.guild as unknown as GuildLike;
      const query = parseSearchQuery(typeof rawQuery === 'string' ? rawQuery : '');
      const limit = typeof rawLimit === 'number' ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 20;
      const offset = typeof rawOffset === 'number' ? Math.min(Math.max(Math.trunc(rawOffset), 0), MAX_OFFSET) : 0;

      const current: SearchTarget = {
        id: msg.channel.id,
        name: 'name' in msg.channel ? `#${(msg.channel as { name: string }).name}` : msg.channel.id,
        parentId: (msg.channel as { parentId?: string | null }).parentId,
      };

      // 対象チャンネル: channels 引数 > in: > 現在のチャンネル
      const requested = [
        ...(typeof channels === 'string' && channels.trim() !== '' ? channels.split(/[,、\s]+/).filter(Boolean) : []),
        ...query.channels,
      ];
      const everywhere = requested.some(v => v.toLowerCase() === 'all');
      const resolved = everywhere
        ? { targets: textChannelsOf(guild).filter(t => !isBlacklisted(t)).slice(0, SEARCH_MAX_CHANNELS), missing: [] }
        : resolveTargets(requested, guild, current);
      // 名指しされたチャンネルは、そのチャンネル自身が登録されているときだけ外す
      // (親の登録まで見るのは、サーバー全体を対象にしたときだけ)
      const blacklist = config.blacklistedChannels ?? [];
      const targets = resolved.targets.filter(t => !blacklist.includes(t.id));
      const { missing } = resolved;
      if (targets.length === 0) {
        const candidates = [...new Set(missing.flatMap(m => channelNameCandidates(guild, m)))].slice(0, 8);
        return [false, {
          error: `対象のチャンネルが見つかりません: ${missing.join(', ') || 'なし'}`
            + (candidates.length > 0 ? `。近い候補: ${candidates.join(', ')}` : '')
            + '。#名前 / ID / URL のどれでも指定できます',
          ...(candidates.length > 0 ? { candidates } : {}),
        }];
      }

      // 公式の検索 API だけを使う。ローカルで絞り直さない (API の判定をそのまま信じる)
      const unsupported: string[] = [];
      if (query.regex !== undefined) unsupported.push('regex');
      if (query.minLength !== undefined || query.maxLength !== undefined) unsupported.push('len');

      // API に渡せる条件。content は語 + フレーズ + 除外語
      const words = [...query.terms, ...query.phrases.map(p => `"${p}"`), ...query.notTerms.map(t => `-${t}`)].join(' ').trim();
      const hasRestriction = words !== '' || query.anyOf.length > 0 || query.from.length > 0 || query.mentions.length > 0
        || query.has.length > 0 || query.pinned === true || query.after !== undefined || query.before !== undefined;
      // 条件が in: だけなら「そのチャンネルの最新」が返るだけなので、検索として扱わない
      if (!hasRestriction) {
        return [false, {
          error: unsupported.length > 0
            ? `この条件は Discord の検索 API では使えません: ${unsupported.join(', ')}`
            : '検索条件がありません。query に語か条件を指定してください',
          hint: '語・from:・in:・mentions:・has:・before:/after:・is:pinned で指定してください'
            + ' (regex と len は API が解釈しません)。'
            + '条件を付けずに直近のメッセージを読みたいだけなら fetch_messages_history を使ってください。',
        }];
      }

      // OR は API が解釈しないので、1 つずつ検索してまとめる
      const contents = query.anyOf.length > 0
        ? query.anyOf.map(alt => (words === '' ? alt : `${words} ${alt}`))
        : [words === '' ? undefined : words];

      const authors = await resolveAuthors(context, query.from);
      if (authors.unresolved.length > 0) {
        log(`search: from:${authors.unresolved.join(',')} に当たるメンバーが見つからないので条件から外しました`);
      }

      const byId = new Map(targets.map(t => [t.id, t]));
      const collected: Array<{ message: ApiMessage, target: SearchTarget }> = [];
      const seen = new Set<string>();
      let total = 0;
      try {
        for (const content of contents) {
          const result = await searchViaApi(context, {
            content, query, channelIds: targets.map(t => t.id), authorIds: authors.ids, limit, offset,
          });
          total = Math.max(total, result.total);
          for (const message of result.messages) {
            if (seen.has(message.id)) continue;
            seen.add(message.id);
            collected.push({ message, target: byId.get(String(message.channel_id)) ?? targets[0]! });
          }
          if (collected.length >= limit) break;
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        log('search: 公式検索に失敗:', reason);
        return [false, {
          error: `Discord の検索 API に失敗しました: ${reason.slice(0, 300)}`,
          hint: 'bot に READ_MESSAGE_HISTORY があり、MESSAGE_CONTENT の privileged intent が有効か確認してください。'
            + '索引がまだのサーバーでは少し待ってからもう一度試してください。',
        }];
      }

      collected.sort((a, b) => (query.sort === 'old' ? 1 : -1) * (timestampOf(a.message) - timestampOf(b.message)));

      const messages = collected.slice(0, limit).map(({ message, target }) => {
        const channelId = message.channel_id ?? target.id;
        const at = timestampOf(message);
        const attachments = message.attachments ?? [];
        return {
          id: message.id,
          url: `https://discord.com/channels/${message.guild_id ?? guild.id}/${channelId}/${message.id}`,
          channelId,
          channelName: target.name,
          author: message.author?.username ?? '?',
          authorId: message.author?.id,
          at: at > 0 ? new Date(at).toISOString() : undefined,
          content: typeof message.content === 'string' ? message.content.slice(0, 400) : '',
          ...(attachments.length > 0 ? { attachments: attachments.slice(0, 5).map(a => a.filename ?? a.url) } : {}),
        };
      });

      return [true, {
        query: describeQuery(query),
        total,
        offset,
        ...(offset + messages.length < total ? { nextOffset: offset + messages.length } : {}),
        // 実際に API に渡した条件 (モデルが「何を検索したか」を確認できるように)
        request: {
          content: contents.filter(c => c !== undefined).join(' OR ') || null,
          channels: targets.map(t => `${t.name}(${t.id})`),
          ...(query.after !== undefined ? { after: new Date(query.after).toISOString() } : {}),
          ...(query.before !== undefined ? { before: new Date(query.before).toISOString() } : {}),
        },
        ...(query.ignored.length > 0 ? { ignoredOperators: query.ignored } : {}),
        ...(unsupported.length > 0 ? { unsupportedOperators: unsupported } : {}),
        ...(missing.length > 0 ? { unknownChannels: missing } : {}),
        // 名前が引けなかった from: は条件から外れている (全員の発言が混ざる) ので、モデルに伝える
        ...(authors.unresolved.length > 0 ? { unknownAuthors: authors.unresolved } : {}),
        // 名前だけだと、モデルが次のツール呼び出しで困る (ID を必ず添える)
        channels: targets.map(t => ({ id: t.id, name: t.name })),
        ...(requested.length === 0
          ? { scope: '現在のチャンネルだけを検索しました。他のチャンネルは channels か in: で指定してください' }
          : {}),
        count: messages.length,
        ...(messages.length === 0
          ? { hint: '条件を緩めるか、期間 (after:) を広げてください。サーバー全体を見るには channels: "all"' }
          : {}),
        ...(messages.length > 0
          ? { next: 'このチャンネルの前後のやり取りは fetch_messages_history に channel (上の channels[].id) かメッセージの url を渡すと読める' }
          : {}),
        messages,
      }];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};
