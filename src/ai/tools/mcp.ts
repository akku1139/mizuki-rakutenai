// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーのツールを、モデルから使えるようにする。
///
/// 少ないうちは 1 つずつそのままツールとして出す。多いと定義だけでトークンを食うので、
/// `search_tools` で探して `run_tool` で呼ぶ 2 つだけを出す (teapot と同じ方式)。

import { flattenToolName } from '../../mcp/names.ts';
import { callMcpTool, getMcpTools } from '../../mcp/registry.ts';
import type { McpTool } from '../../mcp/types.ts';
import type { AITool } from './types.ts';

/** これを超えたら search_tools / run_tool に切り替える */
export const MAX_DIRECT_MCP_TOOLS = 20;
const SEARCH_PAGE_SIZE = 20;

/** 検索語に対する当たり具合 (0 は当たらない) */
const scoreOf = (tool: McpTool, query: string, terms: readonly string[]): number => {
  const hay = (tool.name + ' ' + tool.description + ' ' + tool.server).toLowerCase();
  const name = tool.name.toLowerCase();
  let score = 0;
  if (query && hay.includes(query)) score += 5;
  for (const term of terms) {
    if (hay.includes(term)) score += 2;
    if (name.startsWith(term)) score += 3;
    if (name === term) score += 5;
  }
  return score;
};

const searchTools: AITool = {
  description: 'MCP ツールをキーワードで検索します。query が空なら一覧を返します。'
    + '既定では引数のスキーマを返さないので、必要なときだけ include_schema: true にしてください。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '検索キーワード' },
      offset: { type: 'number', description: 'オフセット (既定 0)' },
      include_schema: { type: 'boolean', description: '引数のスキーマも返す (トークンを使うので既定は false)' },
    },
  },
  async execute({ query, offset, include_schema }) {
    const q = typeof query === 'string' ? query.toLowerCase().trim() : '';
    const start = typeof offset === 'number' ? Math.max(0, Math.trunc(offset)) : 0;
    const terms = q.split(/\s+/).filter(Boolean);
    const matched = getMcpTools()
      .map(tool => ({ tool, score: scoreOf(tool, q, terms) }))
      .filter(x => q === '' || x.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .map(x => x.tool);
    const page = matched.slice(start, start + SEARCH_PAGE_SIZE);
    return [true, {
      tools: page.map(t => ({
        tool_id: flattenToolName(t.server, t.name),
        server: t.server,
        name: t.name,
        description: t.description.slice(0, include_schema === true ? 1_000 : 200),
        ...(include_schema === true ? { inputSchema: t.inputSchema } : {}),
      })),
      totalMatches: matched.length,
      nextOffset: start + page.length < matched.length ? start + page.length : null,
    }];
  },
};

const runTool: AITool = {
  description: 'search_tools で見つけた tool_id を指定して MCP ツールを実行します。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      tool_id: { type: 'string', description: 'search_tools が返した tool_id' },
      arguments: { type: 'object', description: 'ツールに渡す引数' },
    },
    required: ['tool_id'],
  },
  async execute({ tool_id, arguments: args }) {
    if (typeof tool_id !== 'string') return [false, { error: 'tool_id は文字列で指定してください' }];
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const r = await callMcpTool(tool_id, a);
    if (r === null) {
      const near = getMcpTools()
        .map(t => flattenToolName(t.server, t.name))
        .filter(n => n.toLowerCase().includes(tool_id.toLowerCase().slice(0, 20)))
        .slice(0, 5);
      return [false, { error: `unknown tool_id. Closest: ${near.join(', ') || 'none'}` }];
    }
    return r.ok ? [true, r.text] : [false, { error: r.text }];
  },
};

/** MCP のツール 1 つを、そのままモデルのツールにする */
const direct = (tool: McpTool): [string, AITool] => {
  const flat = flattenToolName(tool.server, tool.name);
  return [flat, {
    description: tool.description,
    parametersJsonSchema: tool.inputSchema,
    async execute(args) {
      const r = await callMcpTool(flat, args);
      if (r === null) return [false, { error: 'mcp tool not found' }];
      return r.ok ? [true, r.text] : [false, { error: r.text }];
    },
  }];
};

/** いまつながっている MCP サーバーのツール。接続は増減するので、リクエストのたびに呼ぶ */
export const mcpTools = (): Record<string, AITool> => {
  const tools = getMcpTools();
  if (tools.length === 0) return {};
  if (tools.length <= MAX_DIRECT_MCP_TOOLS) return Object.fromEntries(tools.map(direct));
  return { search_tools: searchTools, run_tool: runTool };
};
