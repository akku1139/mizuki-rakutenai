// SPDX-License-Identifier: AGPL-3.0-or-later

/// 履歴のトークン数の見積もりと、履歴を切ってよい位置。

import type { History } from '../transcript.ts';

/** 使ったトークンの推定。英語は 4 文字 / トークン、日本語は 1.2 トークン / 文字でざっくり数える。 */
export const estimateTokens = (messages: ReadonlyArray<History[number]>): number => {
  let ascii = 0;
  let wide = 0;
  const count = (s: string): void => {
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) > 0x2e7f) wide++;
      else ascii++;
    }
  };
  for (const m of messages) {
    if (typeof m.content === 'string') count(m.content);
    else if (Array.isArray(m.content)) count(JSON.stringify(m.content));
    const calls = (m as { tool_calls?: ReadonlyArray<{ function: { name: string, arguments: string } }> }).tool_calls;
    for (const c of calls ?? []) {
      count(c.function.name);
      count(c.function.arguments);
    }
  }
  return Math.ceil(ascii / 4 + wide * 1.2 + messages.length * 8);
};

/**
 * 予算として使うトークン数。API が返した入力トークン数 (システムプロンプト込み) があれば
 * それを使い、無ければ推定する。推定は実際より小さく出ることがあるので下限としてのみ使う。
 */
export const contextTokens = (messages: ReadonlyArray<History[number]>, reported?: number | undefined): number => {
  const estimated = estimateTokens(messages);
  if (reported === undefined || !Number.isFinite(reported) || reported <= 0) return estimated;
  return Math.max(reported, Math.floor(estimated / 2));
};

/**
 * 履歴を切ってよい位置。先頭から `cut` 件を要約し、`cut` 以降をそのまま残す。
 *
 * - `messages[cut]` が `tool` だと、その呼び出し元の assistant が要約側に落ちて対応が切れる
 * - `messages[cut - 1]` が `tool_calls` 付きの assistant だと、要約側が未回答の呼び出しで終わる
 *
 * どちらも API が 400 を返す形なので、そうならない位置まで戻す。
 */
export const safeCutPoint = (messages: ReadonlyArray<History[number]>, maxCut: number): number => {
  let cut = Math.min(maxCut, messages.length - 1);
  while (cut >= 1) {
    const startsWithTool = messages[cut]!.role === 'tool';
    const endsWithUnansweredCall = ((messages[cut - 1] as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) > 0;
    if (!startsWithTool && !endsWithUnansweredCall) return cut;
    cut -= 1;
  }
  return -1;
};
