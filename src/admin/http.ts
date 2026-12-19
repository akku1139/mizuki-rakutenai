// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネルの API のハンドラが使う型。

/** 見つからないものを指されたときに投げる (404 で返す) */
export class NotFound extends Error {}

export interface ApiRequest {
  query: URLSearchParams,
  /** JSON の本文を読む。JSON でなければ 400 */
  body<T>(): Promise<T>,
}

/** 返した値を JSON にして 200 で返す。投げたエラーは、理由を付けて 400 (NotFound は 404) で返す */
export type Handler = (request: ApiRequest) => unknown;

/** パス → メソッド → ハンドラ。`ANY` は、メソッドごとの指定が無いときに使う */
export type Routes = Record<string, Partial<Record<'ANY' | 'GET' | 'POST' | 'DELETE', Handler>>>;
