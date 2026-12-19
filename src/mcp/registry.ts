// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーの接続管理。
///
/// `data/config.json` の `mcpServers` に書かれたサーバーごとに、接続・ツール一覧・状態を持つ。
/// 接続は切れることがあるので、ツールを呼ぶときにつながっていなければ、そのサーバーだけつなぎ直す。

import { config, type McpServerConfig } from '../config.ts';
import { error } from '../log.ts';
import { connectMcp, splitToolName, type McpCallResult, type McpConnection, type McpTool, type PendingAuthError } from './client.ts';
import { FLOW_TIMEOUT_MS, listenForCallback, McpAuthStore, ServerAuth } from './oauth.ts';

type Status = 'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled' | 'authorizing';

interface Server {
  cfg: McpServerConfig,
  conn?: McpConnection,
  tools: McpTool[],
  status: Status,
  lastError?: string,
  oauthRequired?: boolean,
  /** 進行中の接続と、そのときの設定。同じ設定で同時に何度もつなぎに行かないために持つ */
  connecting?: { cfg: McpServerConfig, done: Promise<void> },
}

const servers = new Map<string, Server>();
const auths = new Map<string, ServerAuth>();
/** 進行中の OAuth フローの、コールバック待ちを閉じる関数 */
const flows = new Map<string, () => Promise<void>>();
const store = new McpAuthStore('./data');

const initialStatus = (cfg: McpServerConfig): Status => (cfg.enabled === false ? 'disabled' : 'disconnected');

/** 接続を差し替える。前の接続は閉じる (残すと、つなぎ直すたびに接続が増える) */
const setConnection = (server: Server, conn: McpConnection | undefined, tools: McpTool[] = []): void => {
  if (server.conn !== conn) void server.conn?.close();
  server.conn = conn;
  server.tools = tools;
};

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

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

const serverNamed = (name: string): Server => {
  const server = servers.get(name);
  if (server === undefined) throw new Error(`no such MCP server: ${name}`);
  return server;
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

/**
 * OAuth の認可を始める。ブラウザで開く URL を返す (認可が要らずにつながったら空文字)。
 *
 * ループバックでコールバックを待ち受け、認可コードが届いたら裏でつなぎ直す。
 * 結果は `getMcpStatus` の状態 (connected / error) に出る。
 */
export const startMcpOAuth = async (name: string): Promise<{ url: string }> => {
  const server = serverNamed(name);
  if (!server.cfg.url) throw new Error('OAuth needs an http(s) url; a stdio server has no authorizer');
  await flows.get(name)?.().catch(() => {});

  const loop = await listenForCallback();
  const auth = new ServerAuth(name, loop.redirectUrl, (s, data) => store.set(s, data));
  auth.hydrate(await store.get(name));
  auths.set(name, auth);
  flows.set(name, loop.close);
  const endFlow = async (): Promise<void> => {
    await loop.close().catch(() => {});
    flows.delete(name);
  };

  server.oauthRequired = true;
  let pending: McpConnection | undefined;
  try {
    // 保存済みのトークンでつながるなら、認可は要らない
    const conn = await connectMcp(server.cfg, auth);
    setConnection(server, conn, await conn.tools());
    server.status = 'connected';
    server.oauthRequired = false;
    await endFlow();
    return { url: '' };
  } catch (err) {
    pending = (err as Partial<PendingAuthError>).connection;
    const url = auth.pendingUrl();
    if (url === undefined) {
      auth.abandon();
      await endFlow();
      throw new Error(`could not start the authorization flow: ${messageOf(err)}`);
    }
    server.status = 'authorizing';
    // ブラウザでの認可が終わるのを裏で待つ
    void (async () => {
      try {
        const { code, iss } = await loop.wait(FLOW_TIMEOUT_MS);
        if (pending === undefined) throw new Error('the authorization flow lost its connection');
        const live = await pending.finishAuth(code, iss ?? auth.expectedIssuer());
        await pending.close().catch(() => {});
        setConnection(server, live, await live.tools());
        server.status = 'connected';
        server.oauthRequired = false;
        server.lastError = undefined;
      } catch (e) {
        auth.abandon();
        if (server.status === 'authorizing') server.status = 'error';
        server.lastError = messageOf(e);
      } finally {
        await endFlow();
      }
    })();
    return { url };
  }
};
