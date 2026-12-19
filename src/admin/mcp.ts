// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネル: MCP サーバーの設定 (`data/config.json` の `mcpServers`) の一覧・追加・削除。

import { config, saveConfig, type McpServerConfig } from '../config.ts';
import { applyMcpConfigs, connectMcpServer, getMcpStatus } from '../mcp/registry.ts';
import type { ApiRequest } from './http.ts';

/** 設定に、いまの接続の状態を添えて返す */
export const listMcpServers = (): unknown => {
  const statuses = new Map(getMcpStatus().map(s => [s.name, s]));
  return (config.mcpServers ?? []).map(c => ({ ...c, ...(statuses.get(c.name) ?? {}) }));
};

export const upsertMcpServer = async (request: ApiRequest): Promise<unknown> => {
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

export const removeMcpServer = ({ query }: ApiRequest): unknown => {
  const name = query.get('name');
  if (!name) throw new Error('name required');
  config.mcpServers = (config.mcpServers ?? []).filter(c => c.name !== name);
  saveConfig();
  applyMcpConfigs(config.mcpServers);
  return { ok: true };
};
