// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーへの接続 (teapot の実装を移植)。
/// 1 つのサーバーにつなぎ、ツールの一覧と呼び出しを、こちらで使う形にして返す。

import { Client, SSEClientTransport, StreamableHTTPClientTransport, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import process from 'node:process';
import type { McpServerConfig } from '../config.ts';

export interface McpTool {
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  server: string,
}

export interface McpCallResult {
  text: string,
  ok: boolean,
}

export interface McpConnection {
  tools(): Promise<McpTool[]>,
  call(name: string, args: unknown): Promise<McpCallResult>,
  /** OAuth の認可コードを受け取って、つなぎ直した接続を返す */
  finishAuth(code: string, iss?: string): Promise<McpConnection>,
  close(): Promise<void>,
}

/** 認可が要るサーバーにつなごうとして失敗したとき、エラーに付けて返す (認可を続けるのに使う) */
export interface PendingAuthError extends Error {
  connection: McpConnection,
}

/** ツール一覧を何ページまで追うか (同じカーソルを返し続けるサーバーで止まらないように) */
const MAX_TOOL_PAGES = 50;

/** base64 の長さから、元のバイト数を見積もる */
const sizeOf = (base64: unknown): string =>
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

const toTools = (list: { tools?: Array<Record<string, unknown>> }, server: string): McpTool[] =>
  (list?.tools ?? []).flatMap(t => {
    if (typeof t['name'] !== 'string' || t['name'] === '') return [];
    const schema = t['inputSchema'];
    return [{
      name: t['name'],
      description: typeof t['description'] === 'string' ? t['description'] : '',
      inputSchema: schema && typeof schema === 'object' && !Array.isArray(schema) ? (schema as Record<string, unknown>) : { type: 'object', properties: {} },
      server,
    }];
  });

type Transport = StreamableHTTPClientTransport | SSEClientTransport | StdioClientTransport;

const transportFor = (cfg: McpServerConfig, authProvider: OAuthClientProvider | undefined): Transport => {
  const kind = cfg.transport ?? (cfg.command && !cfg.url ? 'stdio' : 'http');
  if (kind === 'stdio') {
    if (!cfg.command) throw new Error(`MCP server "${cfg.name}" has no command`);
    return new StdioClientTransport({
      command: cfg.command,
      args: cfg.args ?? [],
      env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
      ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
      stderr: 'inherit',
    });
  }
  if (!cfg.url) throw new Error(`MCP server "${cfg.name}" has no url`);
  const options = {
    redirectPolicy: 'same-origin' as const,
    ...(cfg.headers ? { requestInit: { headers: cfg.headers } } : {}),
    ...(authProvider ? { authProvider } : {}),
  };
  return kind === 'sse'
    ? new SSEClientTransport(new URL(cfg.url), options)
    : new StreamableHTTPClientTransport(new URL(cfg.url), options);
};

export const connectMcp = async (cfg: McpServerConfig, authProvider?: OAuthClientProvider): Promise<McpConnection> => {
  const client = new Client({ name: 'mizuki', version: '1' });
  const transport = transportFor(cfg, authProvider);

  const close = async (): Promise<void> => {
    await client.close().catch(() => {});
  };
  const finishAuth = async (code: string, iss?: string): Promise<McpConnection> => {
    if (!('finishAuth' in transport)) throw new Error('this transport has no OAuth flow');
    // iss があるときは、認可サーバーの照合のために一緒に渡す
    if (iss === undefined) await transport.finishAuth(code);
    else await transport.finishAuth(new URLSearchParams({ code, iss }));
    await close();
    return connectMcp(cfg, authProvider);
  };

  try {
    await client.connect(transport);
  } catch (err) {
    if (authProvider === undefined) throw err;
    // 認可が済んでいないだけかもしれない。認可を続けられるよう、つなぎかけの接続を付けて返す
    const connection: McpConnection = {
      tools: async () => [],
      call: async () => ({ text: 'not connected', ok: false }),
      finishAuth,
      close,
    };
    throw Object.assign(err as Error, { connection }) satisfies PendingAuthError;
  }

  const readResource = async (uri: string): Promise<string> => {
    try {
      const read = await client.readResource({ uri });
      return (read?.contents ?? [])
        .map(c => ('text' in c && typeof c.text === 'string'
          ? c.text
          : `[バイナリ ${c?.mimeType ?? '不明'} (${sizeOf('blob' in c ? c.blob : undefined)} バイト)]`))
        .join('\n')
        .trim();
    } catch (err) {
      return `[${uri} は読めませんでした: ${err instanceof Error ? err.message : String(err)}]`;
    }
  };

  return {
    async tools() {
      const all: McpTool[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const res = await client.listTools(cursor ? { cursor } : undefined);
        all.push(...toTools(res as { tools?: Array<Record<string, unknown>> }, cfg.name));
        const next = res?.nextCursor;
        if (typeof next !== 'string') return all;
        if (seen.has(next)) throw new Error('MCP tool pagination returned the same cursor twice');
        seen.add(next);
        cursor = next;
      }
      throw new Error(`MCP tools/list did not finish within ${MAX_TOOL_PAGES} pages`);
    },
    async call(name, args) {
      const res = await client.callTool({ name, arguments: (args ?? {}) as Record<string, unknown> });
      return resultText(res as Parameters<typeof resultText>[0], readResource);
    },
    finishAuth,
    close,
  };
};

/** サーバー名とツール名を、モデルに見せる 1 つの名前にする */
export const flattenToolName = (server: string, tool: string): string =>
  `mcp__${server.replace(/__/g, '_')}__${tool}`;

export const splitToolName = (flat: string): { server: string, tool: string } | null => {
  if (!flat.startsWith('mcp__')) return null;
  const rest = flat.slice('mcp__'.length);
  const at = rest.indexOf('__');
  if (at <= 0 || at === rest.length - 2) return null;
  return { server: rest.slice(0, at), tool: rest.slice(at + 2) };
};
