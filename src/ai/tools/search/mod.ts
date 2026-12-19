// SPDX-License-Identifier: AGPL-3.0-or-later

/// search_messages: サーバー内のメッセージを検索する。
///
/// Discord の検索 API (`GET /guilds/{id}/messages/search`) だけを使う。API が解釈しない条件
/// (`regex` / `len`) は評価せず、使えなかったことを結果に添える。
/// 使えないときはエラーを返す (自前で遡るフォールバックは持たない — 最新しか見ていないのに
/// 網羅したと誤解させるため)。
///
/// このディレクトリの分担:
/// - types / tokens / when / filters / parse / describe: クエリの文字列 ⇔ `SearchQuery`
/// - targets: どのチャンネルを探すか
/// - authors: `from:` の名前 → ユーザー ID
/// - api: 検索 API の呼び出し
/// - result: モデルに返す形
/// - mod (ここ): ツールの定義と、上の順番での呼び出し

import { log } from '../../../log.ts';
import type { GuildLike } from '../discord.ts';
import { errText, hasMessage, NEEDS_MESSAGE, type AITool, type AIToolResult, type MessageContext } from '../types.ts';
import { MAX_OFFSET, searchViaApi } from './api.ts';
import { resolveAuthors } from './authors.ts';
import { parseSearchQuery } from './parse.ts';
import { describeOutcome, type Hit } from './result.ts';
import { noTargetsError, selectTargets, type SearchTarget } from './targets.ts';
import type { SearchQuery } from './types.ts';

/** API が解釈しないので使えない条件 */
const unsupportedOperators = (query: SearchQuery): string[] => [
  ...(query.regex !== undefined ? ['regex'] : []),
  ...(query.minLength !== undefined || query.maxLength !== undefined ? ['len'] : []),
];

/** API に渡す content: 語 + フレーズ + 除外語 */
const wordsOf = (query: SearchQuery): string =>
  [...query.terms, ...query.phrases.map(p => `"${p}"`), ...query.notTerms.map(t => `-${t}`)].join(' ').trim();

/** 絞り込む条件が 1 つでもあるか (`in:` だけでは「そのチャンネルの最新」が返るだけなので、条件に数えない) */
const hasRestriction = (query: SearchQuery, words: string): boolean =>
  words !== '' || query.anyOf.length > 0 || query.from.length > 0 || query.mentions.length > 0
  || query.has.length > 0 || query.pinned === true || query.after !== undefined || query.before !== undefined;

const noRestrictionError = (unsupported: readonly string[]): AIToolResult => [false, {
  error: unsupported.length > 0
    ? `この条件は Discord の検索 API では使えません: ${unsupported.join(', ')}`
    : '検索条件がありません。query に語か条件を指定してください',
  hint: '語・from:・in:・mentions:・has:・before:/after:・is:pinned で指定してください'
    + ' (regex と len は API が解釈しません)。'
    + '条件を付けずに直近のメッセージを読みたいだけなら fetch_messages_history を使ってください。',
}];

const apiError = (e: unknown): AIToolResult => {
  const reason = e instanceof Error ? e.message : String(e);
  log('search: 公式検索に失敗:', reason);
  return [false, {
    error: `Discord の検索 API に失敗しました: ${reason.slice(0, 300)}`,
    hint: 'bot に READ_MESSAGE_HISTORY があり、MESSAGE_CONTENT の privileged intent が有効か確認してください。'
      + '索引がまだのサーバーでは少し待ってからもう一度試してください。',
  }];
};

interface SearchPlan {
  query: SearchQuery,
  /** API に渡す content。OR は API が解釈しないので、1 つずつ検索してまとめる */
  contents: Array<string | undefined>,
  targets: SearchTarget[],
  authorIds: string[],
  limit: number,
  offset: number,
}

/** content ごとに検索し、重複を除いてまとめる。`limit` 件たまったら残りは検索しない */
const collectHits = async (context: MessageContext, plan: SearchPlan): Promise<{ hits: Hit[], total: number }> => {
  const { query, targets, limit, offset } = plan;
  const byId = new Map(targets.map(t => [t.id, t]));
  const hits: Hit[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const content of plan.contents) {
    const result = await searchViaApi(context, {
      content, query, channelIds: targets.map(t => t.id), authorIds: plan.authorIds, limit, offset,
    });
    total = Math.max(total, result.total);
    for (const message of result.messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      hits.push({ message, target: byId.get(String(message.channel_id)) ?? targets[0]! });
    }
    if (hits.length >= limit) break;
  }
  return { hits, total };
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
      const { targets, missing } = selectTargets(requested, guild, current);
      if (targets.length === 0) return noTargetsError(guild, missing);

      // 公式の検索 API だけを使う。ローカルで絞り直さない (API の判定をそのまま信じる)
      const unsupported = unsupportedOperators(query);
      const words = wordsOf(query);
      if (!hasRestriction(query, words)) return noRestrictionError(unsupported);

      // OR は API が解釈しないので、1 つずつ検索してまとめる
      const contents = query.anyOf.length > 0
        ? query.anyOf.map(alt => (words === '' ? alt : `${words} ${alt}`))
        : [words === '' ? undefined : words];

      const authors = await resolveAuthors(context, query.from);
      if (authors.unresolved.length > 0) {
        log(`search: from:${authors.unresolved.join(',')} に当たるメンバーが見つからないので条件から外しました`);
      }

      let found: { hits: Hit[], total: number };
      try {
        found = await collectHits(context, { query, contents, targets, authorIds: authors.ids, limit, offset });
      } catch (e) {
        return apiError(e);
      }

      return [true, describeOutcome({
        query,
        guildId: guild.id,
        ...found,
        limit,
        offset,
        contents,
        targets,
        defaultScope: requested.length === 0,
        unsupported,
        unknownChannels: missing,
        unknownAuthors: authors.unresolved,
      })];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};
