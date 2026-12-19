// SPDX-License-Identifier: AGPL-3.0-or-later

/// OpenAI互換API向けのAIツール群。
/// akku1139/evex-quotes の src/aitools を移植し、OpenAIのfunction calling形式で使えるようにしたもの。
/// RakutenAIはサーバー側ツールのみ使えるため、このツール群は渡さない。

import { settings } from '../../config.ts';
import { log } from '../../log.ts';
import { memoryTool } from '../../memory/tools.ts';
import type { ToolSpec } from '../types.ts';
import { mcpTools } from './mcp.ts';
import { fetchMessage, fetchMessagesHistory } from './messages.ts';
import { searchMessages } from './search/mod.ts';
import type { AITool, AIToolResult, ToolContext } from './types.ts';
import { readWeb, searchWeb, wikipediaRead, wikipediaSearch } from './web.ts';

/** 組み込みのツール。エンドポイント系は、エンドポイントが設定されているときだけ含める */
export const builtinTools = (): Record<string, AITool> => ({
  memory: memoryTool,
  fetch_message: fetchMessage,
  fetch_messages_history: fetchMessagesHistory,
  search_messages: searchMessages,
  wikipedia_search: wikipediaSearch,
  wikipedia_read: wikipediaRead,
  ...(settings.ai.readabilityEndpoint() ? { read_web: readWeb } : {}),
  ...(settings.ai.searchEndpoint() ? { search_web: searchWeb } : {}),
});

/** いま使えるツール (組み込み + MCP)。MCP は再接続で増減するので、リクエストのたびに呼ぶ */
export const allTools = (): Record<string, AITool> => ({ ...builtinTools(), ...mcpTools() });

/**
 * OpenAI function calling 形式のツール定義に変換する。
 * `$explain` (進捗表示に使う説明) は、ここですべてのツールに足す。実行前に取り除かれるので、
 * ツールの `execute` には渡らない。
 */
export const toOpenAITools = (): Array<Record<string, unknown>> =>
  Object.entries(allTools()).map(([name, t]) => {
    const p = t.parametersJsonSchema as {
      properties?: Record<string, unknown>,
      required?: ReadonlyArray<string>,
    };
    return {
      type: 'function',
      function: {
        name,
        description: t.description,
        parameters: {
          ...p,
          properties: {
            ...p.properties,
            '$explain': { type: 'string', description: 'この関数呼び出しで何をするのかの簡単な説明' },
          },
          required: [...(p.required ?? []), '$explain'],
        },
      },
    };
  });

/** ツールを実行する。存在しないツール名の場合はエラー結果を返す */
export const executeTool = async (
  name: string,
  args: Record<string, unknown>,
  context: ToolContext = {},
): Promise<AIToolResult> => {
  const tool = allTools()[name];
  if (!tool) return [false, { error: `function: ${name} は存在しません` }];
  log('tool call:', name, ':', args);
  return tool.execute(args, context);
};

/** ChatSessionへ渡すToolSpec */
export const toolSpec: ToolSpec = {
  // 毎リクエスト評価する (MCP の再接続でツールが増減するため)
  definitions: toOpenAITools,
  execute: executeTool,
};
