// SPDX-License-Identifier: AGPL-3.0-or-later

/// LAN 向けの管理パネル (Node 組み込み http)。
///
/// bot の状態を見るだけでなく、MCP サーバーの設定・チャンネルのブラックリスト・
/// バックグラウンドジョブの発行もできる。`admin.token` を設定しない限り認証は無いので、
/// 外部には公開しないこと (docs/admin.md)。

import { ChannelType, type Client } from 'discord.js';
import fs from 'node:fs';
import http from 'node:http';
import { getAIStatus } from '../ai/sessions.ts';
import { getAllPrefs } from '../ai/prefs.ts';
import { getAnkas } from '../anka.ts';
import { discord, fluxer } from '../clients.ts';
import { config, saveConfig, settings, type McpServerConfig } from '../config.ts';
import { getSyncPairs } from '../fluxsync/mod.ts';
import { cancelJob, clearFinishedJobs, enqueueJob, getJob, jobSummary, listJobs, type JobRequest } from '../jobs/mod.ts';
import { getLogEntries, log } from '../log.ts';
import { applyMcpConfigs, connectMcpServer, getMcpStatus, startMcpOAuth } from '../mcp/registry.ts';

const UI = fs.readFileSync(new URL('./ui.html', import.meta.url), 'utf8');

/** 見つからないものを指されたときに投げる (404 で返す) */
class NotFound extends Error {}

interface ApiRequest {
  query: URLSearchParams,
  /** JSON の本文を読む。JSON でなければ 400 */
  body<T>(): Promise<T>,
}

/** 返した値を JSON にして 200 で返す。投げたエラーは、理由を付けて 400 (NotFound は 404) で返す */
type Handler = (request: ApiRequest) => unknown;

const blacklist = (): string[] => config.blacklistedChannels ?? [];

/** 親 (スレッドなら親チャンネル、チャンネルならカテゴリ) が登録されていても、ブラックリスト扱いにする */
const isBlacklisted = (channel: { id: string, parentId?: string | null }): boolean =>
  blacklist().includes(channel.id) || (!!channel.parentId && blacklist().includes(channel.parentId));

interface ChannelRow {
  id: string,
  name: string,
  platform: string,
  position?: number,
  blacklisted: boolean,
}

/** サーバーのテキストチャンネルとスレッドを、表示順に「サーバー / カテゴリ / チャンネル」の名前で並べる */
const listChannels = async (client: Client, platform: string): Promise<ChannelRow[]> => {
  const rows: ChannelRow[] = [];
  for (const guild of client.guilds.cache.values()) {
    const categories = new Map(guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory).map(c => [c.id, c.name]));
    const categoryOf = (parentId: string | null | undefined): string => {
      const name = parentId ? categories.get(parentId) : undefined;
      return name ? `${name} / ` : '';
    };

    const all = [...guild.channels.cache.values()].filter(c => c.isTextBased());
    const channels = all
      .filter(c => !c.isThread())
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));
    for (const c of channels) {
      rows.push({ id: c.id, name: `${guild.name} / ${categoryOf(c.parentId)}${c.name}`, platform, position: c.rawPosition ?? 0, blacklisted: isBlacklisted(c) });
    }

    // スレッドは、親チャンネルの名前を付けて並べる (キャッシュにある、アーカイブされていないもの)
    for (const t of all.filter(c => c.isThread())) {
      const parent = t.parent ?? (t.parentId ? await client.channels.fetch(t.parentId).catch(() => null) : null);
      const parentName = parent !== null && 'name' in parent ? parent.name : (t.parentId ?? '?');
      const category = parent !== null && 'parentId' in parent ? categoryOf(parent.parentId) : '';
      rows.push({ id: t.id, name: `${guild.name} / ${category}#${parentName} / ${t.name}`, platform, position: 0, blacklisted: isBlacklisted(t) });
    }
  }
  return rows;
};

/**
 * ブラックリストに登録する ID。親があれば親を登録する。
 * スレッドなら親チャンネル、カテゴリに入っているチャンネルならカテゴリが登録されるので、
 * カテゴリに入っているチャンネルは、カテゴリごと切り替わる。
 */
const blacklistTarget = (channelId: string): string => {
  for (const client of [discord, fluxer]) {
    for (const guild of client.guilds.cache.values()) {
      const channel = guild.channels.cache.get(channelId);
      if (channel?.parentId) return channel.parentId;
    }
  }
  return channelId;
};

const upsertMcpServer = async (request: ApiRequest): Promise<unknown> => {
  const cfg = await request.body<McpServerConfig>();
  const servers = config.mcpServers ??= [];
  const index = servers.findIndex(c => c.name === cfg.name);
  if (index >= 0) servers[index] = cfg;
  else servers.push(cfg);
  saveConfig();
  applyMcpConfigs(servers);
  // つながらなくても設定は保存する (状態は一覧に出る)
  await connectMcpServer(cfg.name).catch(() => {});
  return { ok: true };
};

const removeMcpServer = ({ query }: ApiRequest): unknown => {
  const name = query.get('name');
  if (!name) throw new Error('name required');
  config.mcpServers = (config.mcpServers ?? []).filter(c => c.name !== name);
  saveConfig();
  applyMcpConfigs(config.mcpServers);
  return { ok: true };
};

const setBlacklist = async (request: ApiRequest): Promise<unknown> => {
  const { channelId, blacklisted } = await request.body<{ channelId: string, blacklisted: boolean }>();
  const target = blacklistTarget(channelId);
  config.blacklistedChannels = blacklisted
    ? [...new Set([...blacklist(), target])]
    : blacklist().filter(id => id !== target);
  saveConfig();
  return { ok: true };
};

const routes: Record<string, Partial<Record<'ANY' | 'GET' | 'POST' | 'DELETE', Handler>>> = {
  '/api/status': { ANY: () => ({ ...getAIStatus(), ankas: getAnkas() }) },
  '/api/sync': { ANY: () => getSyncPairs() },
  '/api/ai-prefs': { ANY: () => getAllPrefs() },
  '/api/logs': { ANY: () => getLogEntries() },
  '/api/mcp': {
    GET: () => {
      const statuses = new Map(getMcpStatus().map(s => [s.name, s]));
      return (config.mcpServers ?? []).map(c => ({ ...c, ...(statuses.get(c.name) ?? {}) }));
    },
    POST: upsertMcpServer,
    DELETE: removeMcpServer,
  },
  '/api/mcp/oauth': {
    POST: async request => startMcpOAuth((await request.body<{ name: string }>()).name),
  },
  '/api/mcp/connect': {
    POST: async request => {
      await connectMcpServer((await request.body<{ name: string }>()).name);
      return { ok: true };
    },
  },
  '/api/channels': {
    GET: async () => [...await listChannels(discord, 'discord'), ...await listChannels(fluxer, 'fluxer')],
  },
  '/api/blacklist': { POST: setBlacklist },
  '/api/jobs': {
    GET: ({ query }) => {
      const id = query.get('id');
      if (id === null) return { ...jobSummary(), jobs: listJobs() };
      const job = getJob(id);
      if (job === undefined) throw new NotFound('no such job');
      return job;
    },
    POST: async request => enqueueJob(await request.body<JobRequest>()),
  },
  '/api/jobs/cancel': {
    POST: async request => {
      const { id } = await request.body<{ id?: unknown }>();
      if (typeof id !== 'string') throw new Error('id required');
      return { ok: cancelJob(id) };
    },
  },
  '/api/jobs/clear': { POST: () => ({ removed: clearFinishedJobs() }) },
};

const send = (res: http.ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void => {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
};

const json = (res: http.ServerResponse, status: number, data: unknown): void =>
  send(res, status, JSON.stringify(data), 'application/json; charset=utf-8');

const readBody = async (req: http.IncomingMessage): Promise<string> => {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
};

/** トークンが設定されているときだけ、`Authorization: Bearer <token>` を求める */
const authorized = (req: http.IncomingMessage): boolean => {
  const token = settings.admin.token();
  return !token || req.headers['authorization'] === `Bearer ${token}`;
};

const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  // 画面そのものは認証なしで返す (トークンは画面から入力する)
  if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, UI, 'text/html; charset=utf-8');
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

  const route = routes[url.pathname];
  const handler = route?.[req.method as 'GET' | 'POST' | 'DELETE'] ?? route?.ANY;
  if (handler === undefined) return json(res, 404, { error: 'not found' });

  json(res, 200, await handler({
    query: url.searchParams,
    body: async <T>() => JSON.parse(await readBody(req)) as T,
  }));
};

/** 入力の誤りも、処理中の失敗 (MCP につながらない等) も、理由を返す */
const fail = (res: http.ServerResponse, e: unknown): void => {
  if (res.headersSent) return;
  json(res, e instanceof NotFound ? 404 : 400, { error: e instanceof Error ? e.message : String(e) });
};

/** 管理パネルの HTTP サーバー (待ち受けは始めない) */
export const createAdminServer = (): http.Server =>
  http.createServer((req, res) => void handle(req, res).catch(e => fail(res, e)));

export const setupAdmin = (): void => {
  const port = settings.admin.port();
  createAdminServer().listen(port, () => {
    log(`admin panel listening on http://0.0.0.0:${port}/`);
  });
};
