// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索クエリの文字列を、空白・引用符で区切ったトークンにする。
/// 意味の解釈 (どれが条件で、どれが語か) は parse.ts と filters.ts がする。

export interface Token {
  text: string;
  quoted: boolean;
  negated: boolean;
}

export const tokenize = (raw: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length) break;
    let negated = false;
    while (raw[i] === '-') { negated = true; i++; }
    if (raw[i] === '"' || raw[i] === '“' || raw[i] === '「') {
      const close = raw[i] === '"' ? '"' : raw[i] === '“' ? '”' : '」';
      const end = raw.indexOf(close, i + 1);
      const text = raw.slice(i + 1, end < 0 ? raw.length : end);
      tokens.push({ text, quoted: true, negated });
      i = end < 0 ? raw.length : end + 1;
      continue;
    }
    let text = '';
    while (i < raw.length && !/\s/.test(raw[i]!)) text += raw[i++];
    // 値が空白を含む演算子 (`from:"た こ"`) を拾う
    const colon = text.indexOf(':');
    if (colon > 0 && raw[i] === '"') {
      const end = raw.indexOf('"', i + 1);
      text += `"${raw.slice(i + 1, end < 0 ? raw.length : end)}"`;
      i = end < 0 ? raw.length : end + 1;
    }
    tokens.push({ text, quoted: false, negated });
  }
  return tokens;
};

/** 値を囲む引用符 (`"…"` / `「…」`) を外す */
export const unquote = (value: string): string => value.replace(/^["「]|["」]$/g, '').trim();

/**
 * 日本語の長い塊を、検索 API が扱える語に割る。
 *
 * Discord の `content` は語の一致で探すので、`techfishの不祥事について教えて` のような
 * 文をそのまま渡すと 0 件になる (実測)。助詞・依頼表現で切って `techfish 不祥事` にする。
 */
export const japaneseTerms = (text: string): string[] => {
  if (!/[\u3040-\u30ff\u4e00-\u9faf]/.test(text) || text.length < 4) return [text];
  const separators = [
    'について', 'に関して', 'という', 'って', 'を', 'が', 'は', 'に', 'で', 'と', 'の', 'や', 'も', 'へ',
    'から', 'まで', 'より', '教えて', '探して', '調べて', '見せて', 'ください', 'おしえて', 'さがして',
  ];
  let rest = text;
  for (const sep of separators) rest = rest.split(sep).join(' ');
  return rest
    .split(/[\s　、。,.!?！？「」『』()（）]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
};
