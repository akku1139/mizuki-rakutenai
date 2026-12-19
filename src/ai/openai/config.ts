// SPDX-License-Identifier: AGPL-3.0-or-later

/// OpenAI 互換 API への接続先とモデル (値は `settings.ai.openai()` が作る)。

export interface OpenAICompatConfig {
  /** 例: https://api.openai.com/v1 (末尾に / を付けない) */
  baseUrl: string,
  apiKey: string,
  /** 例: gpt-4o-mini */
  model: string,
  /**
   * コンテキストウィンドウ (トークン)。auto-compact の予算はこの 75%。
   * 未指定ならモデルカタログ (`model-meta.ts`) から引き、それも無ければ 128k を仮定する
   */
  contextWindowTokens?: number,
}
