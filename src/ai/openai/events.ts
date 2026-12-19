// SPDX-License-Identifier: AGPL-3.0-or-later

/// 会話のループが流すイベントのうち、API の応答から組み立てるもの。

import type OpenAI from 'openai';
import type { AIEvent } from '../types.ts';

/** API の失敗を、返信に出すエラーのイベントにする (理由は 500 文字まで) */
export const errorEvent = ({ code, what, err, baseUrl, sessionId }: {
  /** HTTP ステータスなど。分からなければ `-` */
  code: unknown,
  what: string,
  err: unknown,
  baseUrl: string,
  sessionId: string,
}): AIEvent => {
  const reason = err instanceof Error ? err.message : String(err);
  return {
    type: 'error',
    code: String(code),
    message: `${what}: ${reason.slice(0, 500)}`,
    trace: { id: '-', url: `${baseUrl}/chat/completions` },
    threadId: sessionId,
  };
};

/** API が返したトークン数を、フッターに出すイベントにする */
export const usageEvent = (usage: OpenAI.CompletionUsage): AIEvent => ({
  type: 'usage',
  usage: {
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
  },
});
