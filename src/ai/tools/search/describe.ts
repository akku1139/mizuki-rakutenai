// SPDX-License-Identifier: AGPL-3.0-or-later

/// 解釈した検索クエリを、1 行の文字列に戻す。

import type { SearchQuery } from './types.ts';
import { TZ_MS } from './when.ts';

/** 何を条件にしたかを 1 行にする (ツールの結果に添えてモデルに返す) */
export const describeQuery = (q: SearchQuery): string => {
  const parts: string[] = [];
  if (q.terms.length > 0) parts.push(q.terms.join(' '));
  if (q.phrases.length > 0) parts.push(...q.phrases.map(p => `"${p}"`));
  if (q.anyOf.length > 0) parts.push(q.anyOf.join(' OR '));
  if (q.notTerms.length > 0) parts.push(...q.notTerms.map(t => `-${t}`));
  if (q.from.length > 0) parts.push(...q.from.map(f => `from:${f}`));
  if (q.channels.length > 0) parts.push(...q.channels.map(c => `in:${c}`));
  if (q.mentions.length > 0) parts.push(...q.mentions.map(m => `mentions:${m}`));
  if (q.has.length > 0) parts.push(...q.has.map(h => `has:${h}`));
  if (q.pinned === true) parts.push('is:pinned');
  const when = (ms: number): string => new Date(ms + TZ_MS).toISOString().slice(0, 16).replace('T', ' ');
  if (q.after !== undefined) parts.push(`after:${when(q.after)}`);
  if (q.before !== undefined) parts.push(`before:${when(q.before)}`);
  if (q.minLength !== undefined) parts.push(`len:>${q.minLength}`);
  if (q.maxLength !== undefined) parts.push(`len:<${q.maxLength}`);
  if (q.regex !== undefined) parts.push(`regex:${q.regex.source}`);
  if (q.sort === 'old') parts.push('sort:old');
  return parts.length === 0 ? '(条件なし)' : parts.join(' ');
};
