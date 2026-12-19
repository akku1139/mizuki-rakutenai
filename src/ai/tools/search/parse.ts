// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索クエリの文字列を `SearchQuery` にする。
///
/// ここは書かれた条件を解釈するだけで、実際の検索は mod.ts が Discord の検索 API に渡して行う
/// (`regex:` と `len:` は API が解釈しないので、使えなかったことを結果に添える)。

import { applyFilter, FILTERS } from './filters.ts';
import { japaneseTerms, tokenize, unquote } from './tokens.ts';
import { EMPTY_QUERY, type SearchQuery } from './types.ts';

export const parseSearchQuery = (raw: string, now = Date.now()): SearchQuery => {
  const query = EMPTY_QUERY();
  const tokens = tokenize(String(raw ?? ''));
  // OR でつながった語をまとめるため、いったん順番つきで溜める
  const operands: Array<{ text: string, quoted: boolean, negated: boolean, orBefore: boolean }> = [];
  let pendingOr = false;

  for (const token of tokens) {
    const colon = token.text.indexOf(':');
    const key = colon > 0 ? token.text.slice(0, colon).toLowerCase() : '';
    const value = colon > 0 ? token.text.slice(colon + 1) : '';

    if (colon > 0 && FILTERS.has(key)) {
      applyFilter(query, key, value, token.text, now);
      continue;
    }

    if (token.text === 'OR' && !token.negated) { pendingOr = true; continue; }
    if (token.text === 'AND' && !token.negated) continue;

    const text = token.quoted ? unquote(token.text) : token.text;
    if (text === '') continue;
    if (!token.quoted && colon > 0 && !FILTERS.has(key) && /^[a-z_]{2,12}$/.test(key) && !/[/]/.test(value)) {
      // 演算子の形をしているが知らないもの (URL は key に // が入るので除外)
      query.ignored.push(token.text);
      pendingOr = false;
      continue;
    }
    if (token.quoted) {
      operands.push({ text, quoted: true, negated: token.negated, orBefore: pendingOr });
      pendingOr = false;
      continue;
    }
    // 長い日本語の塊は語に割る (API は語の一致で探すため)
    for (const term of japaneseTerms(text)) {
      operands.push({ text: term, quoted: false, negated: token.negated, orBefore: pendingOr });
      pendingOr = false;
    }
  }

  // `a OR b OR c` は 1 つの群にする。否定されたものは群に混ぜず、個別に除外する
  for (let i = 0; i < operands.length; i++) {
    const item = operands[i]!;
    const lower = item.text.toLowerCase();
    if (item.negated) { query.notTerms.push(lower); continue; }
    const group = [lower];
    let j = i + 1;
    while (j < operands.length && operands[j]!.orBefore) {
      const next = operands[j]!;
      if (!next.negated) group.push(next.text.toLowerCase());
      j++;
    }
    if (group.length > 1) query.anyOf.push(...group);
    else if (item.quoted) query.phrases.push(lower);
    else query.terms.push(lower);
    i = j - 1;
  }
  return query;
};
