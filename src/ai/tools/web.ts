// SPDX-License-Identifier: AGPL-3.0-or-later

/// Web を読むツール (Wikipedia、Readability エンドポイント、検索エンドポイント)。

import { settings } from '../../config.ts';
import { errText, type AITool, type AIToolResult } from './types.ts';

export const DEFAULT_UA = 'MizukiBot (https://github.com/akku1139/mizuki-rakutenai)';

const headers = { 'User-Agent': DEFAULT_UA };

const httpError = (res: Response): AIToolResult =>
  [false, { error: `HTTPステータスコード: ${res.status} (${res.statusText})` }];

/// wikipedia_search: Wikipedia記事を検索

export const wikipediaSearch: AITool = {
  description: 'Wikipediaを検索します',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '検索クエリ' },
    },
    required: ['query'],
  },
  async execute({ query }) {
    try {
      const res = await fetch(
        `https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(String(query))}&format=json`,
        { headers },
      );
      if (!res.ok) return httpError(res);
      return [true, ((await res.json()) as { query?: unknown })['query']];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};

/// wikipedia_read: Wikipedia記事の本文を取得

export const wikipediaRead: AITool = {
  description: 'ページタイトルを指定してWikipediaの記事本文を取得します',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'ページタイトル' },
    },
    required: ['title'],
  },
  async execute({ title }) {
    try {
      const res = await fetch(
        `https://ja.wikipedia.org/w/api.php?action=query&prop=extracts&titles=${encodeURIComponent(String(title))}&explaintext=1&format=json`,
        { headers },
      );
      if (!res.ok) return httpError(res);
      return [true, ((await res.json()) as { query?: { pages?: unknown } }).query?.pages];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};

/// read_web: Readabilityエンドポイント経由でWebページを閲覧 (エンドポイントが無い場合は無効)

export const readWeb: AITool = {
  description: 'Readability.jsを使ってWebサイトを閲覧します。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'WebページのURL' },
    },
    required: ['url'],
  },
  async execute({ url }) {
    try {
      const res = await fetch(`${new URL(settings.ai.readabilityEndpoint())}?url=${encodeURIComponent(String(url))}`, { headers });
      if (!res.ok) return httpError(res);
      return [true, await res.json()];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};

/// search_web: 検索エンドポイント経由で Web 検索 (エンドポイントが無い場合は無効)
/// 1 回の tool call で複数クエリを並列実行する。

/** 検索クエリの配列を確かめる。駄目なら理由を返す */
const validQueries = (queries: unknown): string[] | string => {
  if (!Array.isArray(queries)) return 'queries は文字列の配列で指定してください';
  if (queries.length < 1 || queries.length > 6) return 'queries は 1〜6 個指定してください';
  const normalized: string[] = [];
  for (const query of queries) {
    if (typeof query !== 'string') return 'queries の各要素は文字列で指定してください';
    if (query.trim() === '') return 'queries に空の検索クエリは指定できません';
    normalized.push(query.trim());
  }
  return normalized;
};

export const searchWeb: AITool = {
  description: 'Web を検索します。複数の検索クエリを指定すると並列で検索します。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      queries: {
        type: 'array',
        items: {
          type: 'string',
          description: '検索クエリ (スペース区切り、Google 検索と同じ構文が使用可能)',
        },
        minItems: 1,
        maxItems: 6,
        description: '検索クエリの配列。複数指定すると並列で検索します。',
      },
    },
    required: ['queries'],
  },
  async execute({ queries }) {
    try {
      const valid = validQueries(queries);
      if (typeof valid === 'string') return [false, { error: valid }];
      const endpoint = new URL(settings.ai.searchEndpoint());
      const results = await Promise.all(valid.map(async query => {
        const res = await fetch(`${endpoint}?q=${encodeURIComponent(query)}`, { headers });
        return res.ok
          ? { query, result: await res.json() }
          : { query, error: `HTTPステータスコード: ${res.status} (${res.statusText})` };
      }));
      return [true, results];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};
