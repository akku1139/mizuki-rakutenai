// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索クエリの条件 (`from:` `in:` `has:` `before:` …) を 1 つずつ `SearchQuery` に反映する。
/// 条件を足すときは、`FILTERS` に名前を、`applyFilter` に `case` を足す。

import { unquote } from './tokens.ts';
import type { SearchQuery } from './types.ts';
import { duringStart, parseWhen } from './when.ts';

/** 条件として扱う名前 (`名前:値`)。ここに無い名前は、条件ではなく語として扱う */
export const FILTERS = new Set([
  'from', 'author', 'in', 'channel', 'mentions', 'mention', 'has', 'is',
  'before', 'after', 'since', 'until', 'during', 'on', 'len', 'length', 'regex', 're',
  'pinned', 'sort',
]);

/**
 * 条件 1 つ (`key:value`) を `query` に反映する。解釈できない値は `query.ignored` に入れる。
 *
 * @param raw 書かれたままの文字列 (`from:たこ`)。`ignored` にはこれを入れる
 */
export const applyFilter = (query: SearchQuery, key: string, value: string, raw: string, now: number): void => {
  switch (key) {
    case 'from': case 'author':
      query.from.push(unquote(value).toLowerCase());
      break;
    case 'in': case 'channel':
      query.channels.push(unquote(value));
      break;
    case 'mentions': case 'mention':
      query.mentions.push(unquote(value).replace(/[<@!>]/g, ''));
      break;
    case 'has': {
      const has = unquote(value).toLowerCase();
      if (has !== '') query.has.push(has);
      break;
    }
    case 'is': {
      const is = unquote(value).toLowerCase();
      if (is === 'pinned') query.pinned = true;
      else if (is.startsWith('pin')) query.pinned = true;
      else query.ignored.push(raw);
      break;
    }
    case 'pinned':
      query.pinned = !['false', 'no', '0', 'off'].includes(unquote(value).toLowerCase());
      break;
    case 'before': case 'until': {
      const at = parseWhen(value, now);
      if (at !== undefined) query.before = at;
      else query.ignored.push(raw);
      break;
    }
    case 'after': case 'since': {
      const at = parseWhen(value, now);
      if (at !== undefined) query.after = at;
      else query.ignored.push(raw);
      break;
    }
    case 'during': case 'on': {
      const at = key === 'on' ? parseWhen(value, now) : duringStart(value, now);
      if (at !== undefined) {
        query.after = at;
        if (key === 'on') {
          const day = parseWhen(value, now);
          if (day !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(unquote(value))) query.before = day + 86_400_000;
        }
      } else query.ignored.push(raw);
      break;
    }
    case 'len': case 'length': {
      const m = /^([<>]?)(\d+)$/.exec(unquote(value));
      if (m === null) { query.ignored.push(raw); break; }
      const n = Number(m[2]);
      if (m[1] === '<') query.maxLength = n;
      else if (m[1] === '>') query.minLength = n;
      else { query.minLength = n; query.maxLength = n; }
      break;
    }
    case 'regex': case 're': {
      const body = unquote(value);
      const m = /^\/(.*)\/([a-z]*)$/.exec(body);
      try {
        query.regex = m !== null ? new RegExp(m[1]!, m[2] || 'i') : new RegExp(body, 'i');
      } catch {
        query.ignored.push(raw);
      }
      break;
    }
    case 'sort': {
      const v = unquote(value).toLowerCase();
      query.sort = (v === 'old' || v === 'oldest' || v === 'asc') ? 'old' : 'new';
      break;
    }
    default:
      query.ignored.push(raw);
  }
};
