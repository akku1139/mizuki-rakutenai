// SPDX-License-Identifier: AGPL-3.0-or-later

/// auto-compact の予算 (コンテキストウィンドウの 75%) を決める。
/// ウィンドウは 設定 > モデルカタログ (model-meta.ts) > 既定 (128k) の順。

import { log } from '../../../log.ts';
import type { OpenAICompatConfig } from '../config.ts';
import { contextLengthFor, fetchModelListCached } from '../model-meta.ts';

/** コンテキストウィンドウが分からないときの想定値 */
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** この割合まで使ったら auto-compact する */
const COMPACT_AT_SHARE = 0.75;

/**
 * auto-compact の予算 (コンテキストウィンドウの 75%) を返す関数を作る。
 * ウィンドウは 設定 > モデルカタログ > 既定 (128k) の順で決める。
 * カタログは 1 セッションにつき 1 回だけ引く (DB 自体は model-meta 側でキャッシュされる)。
 */
export const budgetFor = (config: OpenAICompatConfig): (() => Promise<number>) => {
  let catalog: Promise<number | undefined> | undefined;
  let loggedSource: string | undefined;

  const contextWindow = async (): Promise<{ tokens: number, source: 'config' | 'catalog' | 'default' }> => {
    const configured = config.contextWindowTokens;
    if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
      return { tokens: configured, source: 'config' };
    }
    catalog ??= fetchModelListCached(config.baseUrl, config.apiKey)
      .then(list => contextLengthFor(list, config.model))
      .catch(() => undefined);
    const tokens = await catalog;
    if (tokens !== undefined && Number.isFinite(tokens) && tokens > 0) return { tokens, source: 'catalog' };
    return { tokens: DEFAULT_CONTEXT_WINDOW_TOKENS, source: 'default' };
  };

  // 最初のリクエストでカタログ待ちにならないよう、先に引き始めておく
  if (config.contextWindowTokens === undefined) void contextWindow();

  return async () => {
    const { tokens, source } = await contextWindow();
    const budget = Math.round(tokens * COMPACT_AT_SHARE);
    // 出どころが変わったときだけログに出す
    if (loggedSource !== source) {
      loggedSource = source;
      log(`compact: コンテキストウィンドウ ${tokens.toLocaleString()} トークン (${source}) → 予算 ${budget.toLocaleString()}`);
    }
    return budget;
  };
};
