// SPDX-License-Identifier: AGPL-3.0-or-later

/// chat/completions のストリームを読み、1 回分の応答に組み立てる。

import type OpenAI from 'openai';
import type { AIEvent } from '../types.ts';
import { reasoningOf } from './wire.ts';

export interface ToolCall {
  id: string,
  name: string,
  /** JSON の文字列。モデルが壊れた JSON を返すこともある */
  arguments: string,
}

export interface Completion {
  text: string,
  /** 思考過程。表示用で、再送するかは wire.ts が決める */
  reasoning: string,
  calls: ToolCall[],
  finishReason: string | undefined,
  usage: OpenAI.CompletionUsage | undefined,
}

/**
 * ストリームを最後まで読む。本文と思考過程は届いた分からイベントとして流し、
 * 読み終えたら組み立てた応答を返す。
 */
export async function* readCompletion(
  stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
): AsyncGenerator<AIEvent, Completion> {
  let text = '';
  let reasoning = '';
  let finishReason: string | undefined;
  let usage: OpenAI.CompletionUsage | undefined;
  const calls = new Map<number, ToolCall>();

  for await (const chunk of stream) {
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {};

      // reasoning は SDK の型に無いので、互換サーバーの独自フィールドから拾う。
      // ツール呼び出しと同じチャンクに載ることもあるため、先に処理する
      const thought = reasoningOf(delta);
      if (thought.length > 0) {
        if (reasoning === '') yield { type: 'reasoning-start' };
        reasoning += thought;
        yield { type: 'reasoning-delta', text: thought };
      }

      // ツール呼び出しは、名前と引数が何チャンクにも分かれて届く
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const slot = calls.get(tc.index ?? 0) ?? { id: tc.id ?? '', name: '', arguments: '' };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') slot.arguments += tc.function.arguments;
          calls.set(tc.index ?? 0, slot);
        }
        continue;
      }

      if (choice.finish_reason != null) finishReason = choice.finish_reason;

      // 古いスタイル (completions系) は delta.content ではなく choices[].text に本文が載る
      const legacyText = (choice as { text?: unknown }).text;
      const piece = typeof legacyText === 'string' && delta.content == null ? legacyText : delta.content;
      if (typeof piece === 'string' && piece.length > 0) {
        text += piece;
        yield { type: 'text-delta', text: piece };
      }
    }
    if (chunk.usage != null) usage = chunk.usage;
  }

  return {
    text,
    reasoning,
    // IDが無いツール呼び出しには、assistant側とtool側で同じIDを振る
    calls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => ({ ...call, id: call.id || `call_${crypto.randomUUID()}` })),
    finishReason,
    usage,
  };
}
