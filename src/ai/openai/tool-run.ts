// SPDX-License-Identifier: AGPL-3.0-or-later

/// モデルが呼んだツールを 1 つ実行し、結果を履歴に積む。
///
/// 守ること: 何が起きても結果を 1 つ積む (例外もエラーの本文にして積む)。
/// 積まないと `assistant` の `tool_calls` だけが履歴に残り、以降のリクエストが 400 になる。

import type { ToolContext } from '../tools/types.ts';
import type { AIEvent, ToolSpec } from '../types.ts';
import type { ToolCall } from './stream.ts';
import type { Transcript } from './transcript.ts';

/**
 * 1 つのツール出力を履歴に積む上限 (文字)。compact はリクエストの前にしか走らないので、
 * 1 ラウンドで積む量を抑えないと、窓を超えて 400 になる (実測: 1M のモデルに 1,885,392 トークン)。
 */
const MAX_TOOL_RESULT_CHARS = 50_000;

export interface ToolRun {
  /** 使えるツール。無ければ、呼び出しはすべてエラーにする */
  tools: ToolSpec | undefined,
  /** ツールが動く場面 (呼び出し元メッセージなど) */
  context: ToolContext | undefined,
  /** 進捗表示をまとめる単位 */
  sessionId: string,
  transcript: Transcript,
}

/** いま使えるツールの定義 (定義が関数なら、呼ぶたびに評価する) */
export const toolDefinitions = (tools: ToolSpec | undefined): Array<Record<string, unknown>> => {
  if (tools === undefined) return [];
  return typeof tools.definitions === 'function' ? tools.definitions() : tools.definitions;
};

/** ツールを 1 つ実行し、結果を履歴に積む */
export async function* runTool(call: ToolCall, { tools, context, sessionId, transcript }: ToolRun): AsyncGenerator<AIEvent> {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    // 引数が壊れている場合は空で実行
  }
  // $explain は進捗表示用。ツールには渡さない
  const explain = typeof args['$explain'] === 'string' ? args['$explain'] : undefined;
  delete args['$explain'];

  yield {
    type: 'tool-call-detail',
    data: { name: call.name, description: explain ?? '', groupId: sessionId },
  };

  let result: [true, unknown] | [false, { error: string }];
  try {
    result = tools !== undefined
      ? await tools.execute(call.name, args, context)
      : [false, { error: 'ツールが利用できません' }];
  } catch (err) {
    // 例外をここで止める。外に漏らすと assistant(tool_calls) だけが履歴に残り、
    // 以降のリクエストが「tool の応答が無い」で 400 になる
    result = [false, { error: err instanceof Error ? err.message : String(err) }];
  }

  yield {
    type: 'tool-result',
    data: { name: call.name, ok: result[0], value: result[0] ? undefined : result[1] },
  };

  // JSON.stringify(undefined) は undefined になり、content の無い tool メッセージになる
  const raw = JSON.stringify(result[1]) ?? 'null';
  transcript.pushToolResult(call.id, raw.length > MAX_TOOL_RESULT_CHARS
    ? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[ツール出力が長いため ${(raw.length - MAX_TOOL_RESULT_CHARS).toLocaleString()} 文字を省略しました]`
    : raw);
}
