// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP のツールの結果を、モデルに渡せるテキストにする。
///
/// 守ること: text 以外のブロック (`resource` / `resource_link` / `image` / `audio` /
/// `structuredContent`) を捨てない。`tests/mcp-result.test.ts` が見ている。

import type { McpCallResult } from './types.ts';

/** base64 の長さから、元のバイト数を見積もる */
export const sizeOf = (base64: unknown): string =>
  Math.round((typeof base64 === 'string' ? base64.length : 0) * 0.75).toLocaleString();

/** ツール結果の中の 1 ブロック */
interface ContentBlock {
  type?: string,
  text?: unknown,
  mimeType?: string,
  data?: unknown,
  uri?: unknown,
  name?: string,
  resource?: { text?: unknown, blob?: unknown, uri?: unknown, mimeType?: string },
}

/** ツール結果の中の 1 ブロックを、モデルに渡せるテキストにする */
const blockText = async (block: ContentBlock, read: (uri: string) => Promise<string>): Promise<string> => {
  const type = block?.type;
  if (type === 'text' && typeof block.text === 'string') return block.text;
  if (type === 'image') return `[画像 ${block.mimeType ?? '不明'} (${sizeOf(block.data)} バイト)]`;
  if (type === 'audio') return `[音声 ${block.mimeType ?? '不明'} (${sizeOf(block.data)} バイト)]`;
  // 埋め込みリソース: テキストなら中身、blob なら概要、uri だけなら取りに行く
  if (type === 'resource') {
    const resource = block.resource ?? {};
    if (typeof resource.text === 'string') return resource.text;
    if (typeof resource.blob === 'string') return `[バイナリ ${resource.mimeType ?? '不明'} (${sizeOf(resource.blob)} バイト)]`;
    if (typeof resource.uri === 'string') return await read(resource.uri);
    return '[resource content omitted]';
  }
  // リソースへのリンク: 中身を取りに行く (取れなければリンクを返す)
  if (type === 'resource_link') {
    if (typeof block.uri !== 'string') return '[resource_link content omitted]';
    const body = await read(block.uri);
    return body !== '' ? body : `[${block.name ?? 'resource'}] ${block.uri}`;
  }
  return type === undefined ? '' : `[${type} content omitted]`;
};

/**
 * ツールの結果をテキストにする。
 *
 * MCP のツール結果は text だけではない。GitHub MCP の `get_file_contents` のように
 * `resource` (埋め込みリソース) で返す実装があり、text 以外を捨てるとモデルには
 * 「[resource content omitted]」しか届かない (実際にこれでファイルの中身が読めなかった)。
 */
export const resultText = async (
  result: { content?: Array<Record<string, unknown>>, structuredContent?: unknown, isError?: boolean },
  readResource: (uri: string) => Promise<string>,
): Promise<McpCallResult> => {
  const parts: string[] = [];
  for (const block of result?.content ?? []) {
    const text = await blockText(block, readResource);
    if (text !== '') parts.push(text);
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  const text = parts.join('\n').trim();
  return { text: text === '' ? '(no content)' : text, ok: result?.isError !== true };
};
