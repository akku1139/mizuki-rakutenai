// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーの接続管理。
///
/// `data/config.json` の `mcpServers` に書かれたサーバーごとに、接続・ツール一覧・状態を持つ (state.ts)。
/// 接続は切れることがあるので、ツールを呼ぶときにつながっていなければ、そのサーバーだけつなぎ直す。
/// OAuth の認可は authorize.ts。

import { config, type McpServerConfig } from '../config.ts';
import { error } from '../log.ts';
import { connectMcp } from './client.ts';
import { splitToolName } from './names.ts';
import { ServerAuth } from './oauth.ts';
import { auths, initialStatus, messageOf, serverNamed, servers, setConnection, store, type Server } from './state.ts';
import type { McpCallResult, McpTool } from './types.ts';

/** 設定の一覧を反映する。消えたサーバーと、設定が変わったサーバーの接続は閉じる */
export const applyMcpConfigs = (configs: McpServerConfig[]): void => {
  const wanted = new Set(configs.map(c => c.name));
  for (const [name, server] of servers) {
    if (wanted.has(name)) continue;
    setConnection(server, undefined);
    servers.delete(name);
  }
  for (const cfg of configs) {
    const server = servers.get(cfg.name);
    if (server === undefined) {
      servers.set(cfg.name, { cfg, tools: [], status: initialStatus(cfg) });
      continue;
    }
    if (JSON.stringify(server.cfg) === JSON.stringify(cfg)) continue;
    setConnection(server, undefined);
    server.status = initialStatus(cfg);
    server.cfg = cfg;
  }
};

/** 保存済みの認可情報を読んだ OAuth プロバイダ (サーバーごとに 1 つ) */
const authFor = async (name: string): Promise<ServerAuth> => {
  const existing = auths.get(name);
  if (existing !== undefined) return existing;
  const auth = new ServerAuth(name, 'http://127.0.0.1/callback', (server, data) => store.set(server, data));
  auth.hydrate(await store.get(name));
  auths.set(name, auth);
  return auth;
};

const needsAuth = (e: unknown): boolean => {
  const status = (e as { status?: number })?.status;
  return status === 401 || status === 403 || /unauthoriz|invalid_token|authorization required/i.test(messageOf(e));
};

/**
 * つなぎ、ツール一覧を取る。失敗したら状態に理由を残して throw する。
 * つないでいる間に設定が変わったら、その結果は捨てる (新しい設定でつなぎ直す側に任せる)。
 */
const connect = (server: Server): Promise<void> => {
  const { cfg } = server;
  if (server.connecting?.cfg === cfg) return server.connecting.done;
  const current = (): boolean => server.cfg === cfg;
  const run = async (): Promise<void> => {
    server.status = 'connecting';
    server.lastError = undefined;
    try {
      const conn = await connectMcp(cfg, await authFor(cfg.name));
      const tools = await conn.tools();
      if (!current()) { void conn.close(); return; }
      setConnection(server, conn, tools);
      server.status = 'connected';
      server.oauthRequired = false;
    } catch (e) {
      if (current()) {
        server.status = 'error';
        server.lastError = messageOf(e);
        if (needsAuth(e)) {
          server.oauthRequired = true;
          server.lastError = 'this server requires OAuth — use authorize';
        }
      }
      throw e;
    }
  };
  const attempt = { cfg, done: run() };
  server.connecting = attempt;
  // 終わったら、進行中の印を外す (その間に別の接続が始まっていたら、そちらは残す)
  const clear = (): void => { if (server.connecting === attempt) server.connecting = undefined; };
  attempt.done.then(clear, clear);
  return attempt.done;
};

/** 1 つのサーバーにつなぐ (管理パネルの「接続」)。無効にしてあるサーバーでもつなぐ */
export const connectMcpServer = (name: string): Promise<void> => connect(serverNamed(name));

/** 設定にあるサーバーすべてにつなぐ (起動時)。つながらないサーバーがあっても続ける */
export const connectAllMcp = async (): Promise<void> => {
  applyMcpConfigs(config.mcpServers ?? []);
  await Promise.all([...servers.values()].map(async server => {
    if (server.cfg.enabled === false) { server.status = 'disabled'; return; }
    await connect(server).catch(e => error('mcp connect failed:', server.cfg.name, e));
  }));
};

/** いまつながっているサーバーのツール */
export const getMcpTools = (): McpTool[] =>
  [...servers.values()].filter(s => s.status === 'connected').flatMap(s => s.tools);

/** `mcp__サーバー__ツール` の名前でツールを呼ぶ。MCP のツール名でなければ null */
export const callMcpTool = async (flatName: string, args: unknown): Promise<McpCallResult | null> => {
  const parts = splitToolName(flatName);
  if (!parts) return null;
  const server = servers.get(parts.server);
  if (server === undefined) return { ok: false, text: `no such MCP server: ${parts.server}` };
  // 切れていたら、このサーバーだけつなぎ直す (無効・認可待ちのサーバーには手を出さない)
  if (server.status !== 'connected' && server.status !== 'disabled' && server.status !== 'authorizing') {
    await connect(server).catch(() => {});
  }
  if (server.status !== 'connected' || server.conn === undefined) {
    return { ok: false, text: `MCP server "${parts.server}" is not connected` };
  }
  try {
    return await server.conn.call(parts.tool, args);
  } catch (e) {
    return { ok: false, text: `MCP call failed: ${messageOf(e)}` };
  }
};

export const getMcpStatus = (): Array<{ name: string, status: string, toolCount: number, lastError?: string, oauthRequired?: boolean }> =>
  [...servers.values()].map(s => ({
    name: s.cfg.name,
    status: s.status,
    toolCount: s.tools.length,
    lastError: s.lastError,
    oauthRequired: s.oauthRequired,
  }));
