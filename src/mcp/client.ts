// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーへの接続 (teapot の実装を移植)。
/// 1 つのサーバーにつなぎ、ツールの一覧と呼び出しを、こちらで使う形 (types.ts) にして返す。
/// 結果をテキストにする処理は result.ts。

import { Client, SSEClientTransport, StreamableHTTPClientTransport, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import process from 'node:process';
import type { McpServerConfig } from '../config.ts';
import { resultText, sizeOf } from './result.ts';
import type { McpConnection, McpTool, PendingAuthError } from './types.ts';

/** ツール一覧を何ページまで追うか (同じカーソルを返し続けるサーバーで止まらないように) */
const MAX_TOOL_PAGES = 50;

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
