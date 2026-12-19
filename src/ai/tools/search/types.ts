// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索クエリを解釈した結果の形 (`SearchQuery`)。
///
/// 書き方は Discord の検索と同じ (`from:` `in:` `mentions:` `has:` `before:` `after:` `pinned:` `-除外`) で、
/// `OR`・フレーズ・`regex:`・`len:` を足してある。
///
///   レビュー from:たこ has:image after:2026-10-01
///   "デプロイ 失敗" -warn in:#dev
///   OR でつなぐとどれか 1 つ、`-` を付けると除外。

export type SearchSort = 'new' | 'old';

export interface SearchQuery {
  /** すべて含む語 (小文字) */
  terms: string[];
  /** 空白込みのフレーズ (小文字) */
  phrases: string[];
  /** どれか 1 つ含めばよい語 (OR でつないだもの) */
  anyOf: string[];
  /** 含んではいけない語 */
  notTerms: string[];
  /** from: の値 (ユーザー ID / ユーザー名 / 表示名。小文字) */
  from: string[];
  /** in: の値 (チャンネル ID / #名前 / メッセージ URL) */
  channels: string[];
  /** mentions: の値 (ユーザー ID) */
  mentions: string[];
  /** has: の値 (link / embed / image / file / sticker / poll / reaction / sound) */
  has: string[];
  /** これより前 (ms) */
  before?: number;
  /** これより後 (ms) */
  after?: number;
  /** is:pinned / pinned:true */
  pinned?: boolean;
  /** len:>100 など */
  minLength?: number;
  maxLength?: number;
  /** regex:/…/i */
  regex?: RegExp;
  sort: SearchSort;
  /** 解釈できなかった演算子 (結果に添えてモデルに返す) */
  ignored: string[];
}

export const EMPTY_QUERY = (): SearchQuery => ({
  terms: [], phrases: [], anyOf: [], notTerms: [], from: [], channels: [], mentions: [], has: [],
  sort: 'new', ignored: [],
});
