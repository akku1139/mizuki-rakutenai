// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索の結果を、モデルに返す形にする。

import type { ApiMessage } from './api.ts';
import { timestampOf } from './api.ts';
import { describeQuery } from './describe.ts';
import type { SearchTarget } from './targets.ts';
import type { SearchQuery } from './types.ts';

export interface Hit {
  message: ApiMessage,
  /** 見つかったチャンネル */
  target: SearchTarget,
}

/** 見つかったメッセージ 1 件を、モデルに見せる形にする (本文は 400 文字まで) */
const describeHit = ({ message, target }: Hit, guildId: string): Record<string, unknown> => {
  const channelId = message.channel_id ?? target.id;
  const at = timestampOf(message);
  const attachments = message.attachments ?? [];
  return {
    id: message.id,
    url: `https://discord.com/channels/${message.guild_id ?? guildId}/${channelId}/${message.id}`,
    channelId,
    channelName: target.name,
    author: message.author?.username ?? '?',
    authorId: message.author?.id,
    at: at > 0 ? new Date(at).toISOString() : undefined,
    content: typeof message.content === 'string' ? message.content.slice(0, 400) : '',
    ...(attachments.length > 0 ? { attachments: attachments.slice(0, 5).map(a => a.filename ?? a.url) } : {}),
  };
};

export interface SearchOutcome {
  query: SearchQuery,
  guildId: string,
  /** 見つかったメッセージ (まだ並べ替えていない) */
  hits: Hit[],
  total: number,
  limit: number,
  offset: number,
  /** API に渡した content (OR は 1 つずつ) */
  contents: Array<string | undefined>,
  targets: SearchTarget[],
  /** チャンネルの指定が 1 つも無かった (現在のチャンネルだけを見た) */
  defaultScope: boolean,
  /** API が解釈しないので使えなかった条件 */
  unsupported: string[],
  /** 見つからなかったチャンネルの指定 */
  unknownChannels: string[],
  /** 名前を引けなかった `from:` */
  unknownAuthors: string[],
}

/** ツールの結果 (成功) を組み立てる */
export const describeOutcome = (o: SearchOutcome): Record<string, unknown> => {
  const { query, offset, total, targets } = o;
  const sorted = [...o.hits].sort((a, b) => (query.sort === 'old' ? 1 : -1) * (timestampOf(a.message) - timestampOf(b.message)));
  const messages = sorted.slice(0, o.limit).map(hit => describeHit(hit, o.guildId));
  return {
    query: describeQuery(query),
    total,
    offset,
    ...(offset + messages.length < total ? { nextOffset: offset + messages.length } : {}),
    // 実際に API に渡した条件 (モデルが「何を検索したか」を確認できるように)
    request: {
      content: o.contents.filter(c => c !== undefined).join(' OR ') || null,
      channels: targets.map(t => `${t.name}(${t.id})`),
      ...(query.after !== undefined ? { after: new Date(query.after).toISOString() } : {}),
      ...(query.before !== undefined ? { before: new Date(query.before).toISOString() } : {}),
    },
    ...(query.ignored.length > 0 ? { ignoredOperators: query.ignored } : {}),
    ...(o.unsupported.length > 0 ? { unsupportedOperators: o.unsupported } : {}),
    ...(o.unknownChannels.length > 0 ? { unknownChannels: o.unknownChannels } : {}),
    // 名前が引けなかった from: は条件から外れている (全員の発言が混ざる) ので、モデルに伝える
    ...(o.unknownAuthors.length > 0 ? { unknownAuthors: o.unknownAuthors } : {}),
    // 名前だけだと、モデルが次のツール呼び出しで困る (ID を必ず添える)
    channels: targets.map(t => ({ id: t.id, name: t.name })),
    ...(o.defaultScope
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
  };
};
