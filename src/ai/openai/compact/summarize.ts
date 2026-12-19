// SPDX-License-Identifier: AGPL-3.0-or-later

/// 古い履歴を、モデルに 1 通のメモへ圧縮させる。

import type OpenAI from 'openai';
import { COMPACT_INSTRUCTION, COMPACT_UPDATE_INSTRUCTION } from './prompt.ts';

/**
 * 要約を 1 回リクエストする (ツールは渡さない)。前回のメモがあれば、それを更新させる。
 * 失敗は例外のまま返す (やり直すか諦めるかは `Compactor` が決める)。
 *
 * @param messages 要約する履歴。送る形 (wire.ts の `toWire`) に直してあること
 */
export const requestSummary = async (client: OpenAI, { model, messages, previous, timeoutMs }: {
  model: string,
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  previous: string | undefined,
  timeoutMs: number,
}): Promise<string> => {
  const response = await client.chat.completions.create({
    model,
    messages: [
      ...messages,
      {
        role: 'user',
        content: (previous !== undefined ? `<conversation_checkpoint>\n${previous}\n</conversation_checkpoint>\n\n` : '')
          + COMPACT_INSTRUCTION
          + (previous !== undefined ? COMPACT_UPDATE_INSTRUCTION : ''),
      },
    ],
    stream: false,
  }, { timeout: timeoutMs });
  return response.choices?.[0]?.message?.content ?? '';
};
