// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP の接続を、こちらで使う形にしたもの (ツール、呼び出しの結果、接続)。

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
