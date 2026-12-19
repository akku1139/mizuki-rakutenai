// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーごとの状態 (設定・接続・ツール・認可)。registry.ts と authorize.ts が共有する。

import type { McpServerConfig } from '../config.ts';
import { McpAuthStore } from './auth-store.ts';
import type { ServerAuth } from './oauth.ts';
import type { McpConnection, McpTool } from './types.ts';

export type Status = 'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled' | 'authorizing';

export interface Server {
  cfg: McpServerConfig,
  conn?: McpConnection,
  tools: McpTool[],
  status: Status,
  lastError?: string,
  oauthRequired?: boolean,
  /** 進行中の接続と、そのときの設定。同じ設定で同時に何度もつなぎに行かないために持つ */
  connecting?: { cfg: McpServerConfig, done: Promise<void> },
}

/** `data/config.json` の `mcpServers` にあるサーバー (名前 → 状態) */
export const servers = new Map<string, Server>();
/** サーバーごとの OAuth プロバイダ */
export const auths = new Map<string, ServerAuth>();
export const store = new McpAuthStore('./data');

export const initialStatus = (cfg: McpServerConfig): Status => (cfg.enabled === false ? 'disabled' : 'disconnected');

/** 接続を差し替える。前の接続は閉じる (残すと、つなぎ直すたびに接続が増える) */
export const setConnection = (server: Server, conn: McpConnection | undefined, tools: McpTool[] = []): void => {
  if (server.conn !== conn) void server.conn?.close();
  server.conn = conn;
  server.tools = tools;
};

export const serverNamed = (name: string): Server => {
  const server = servers.get(name);
  if (server === undefined) throw new Error(`no such MCP server: ${name}`);
  return server;
};

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
