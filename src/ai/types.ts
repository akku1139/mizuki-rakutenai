// SPDX-License-Identifier: AGPL-3.0-or-later

/// AIバックエンド (RakutenAI / OpenAI互換API) の共通インターフェース。
/// イベント型は @evex/rakutenai の Thread.sendMessage の戻り値を元にしている。
/// SDK 側に増えた種類は、アダプタ (RakutenAIChat) が `provider-event` にまとめて流す。

import type { ToolContext } from './tools/types.ts';

export type AIEvent =
  | { type: 'ack', messageId: string }
  | { type: 'text-delta', text: string }
  | { type: 'reasoning-start' }
  | { type: 'reasoning-delta', text: string }
  | { type: 'done', messageIds: string[] }
  | { type: 'usage', usage: {
      inputTokens: number,
      outputTokens: number,
      cachedInputTokens?: number,
    } }
  | { type: 'notification', data: any }
  | { type: 'disconnected' }
  | { type: 'tool-call', data: unknown }
  | { type: 'tool-call-detail', data: {
      name: string,
      description: string,
      groupId: string,
    } }
  | { type: 'tool-result', data: {
      name: string,
      ok: boolean,
      /** ok=falseの場合のエラー情報 */
      value?: unknown,
    } }
  | { type: 'image-thumbnail', url: string }
  | { type: 'image', url: string }
  /** プロバイダ固有のイベント (進捗の文言など)。ログに出すだけで、返信には使わない */
  | { type: 'provider-event', kind: string, data: unknown }
  | { type: 'error', code: string, message: string, trace: {
      id: string,
      url: string,
    }, threadId: string };

export interface ChatFile {
  fileId: string,
  fileUrl: string,
  fileName: string,
  isImage: boolean,
}

export type ChatContents = Array<
  | { type: 'text', text: string }
  | { type: 'file', file: ChatFile }
>;

/** プロバイダ非依存のツール群。definitionsはOpenAI function calling形式 */
export interface ToolSpec {
  /**
   * ツール定義。**関数ならリクエストのたびに評価する** (MCP のサーバーは再接続でツールが増減するので、
   * セッション生成時の一覧を固定すると、接続が切れた瞬間に作られたセッションが以後ずっと
   * MCP ツール無しになる)。
   */
  definitions: Array<Record<string, unknown>> | (() => Array<Record<string, unknown>>),
  execute(
    name: string,
    args: Record<string, unknown>,
    context?: ToolContext,
  ): Promise<[true, unknown] | [false, { error: string }]>,
}

/** 1チャンネルごとの会話セッション。RakutenAIのスレッド or クライアント側履歴。 */
export interface ChatSession {
  /** ログ表示用のラベル (例: "rakutenai", "openai/gpt-4o-mini") */
  readonly label: string,
  readonly id: string,
  uploadFile(opts: { file: File, isImage?: boolean }): Promise<ChatFile>,
  sendMessage(message: {
    mode?: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ',
    contents: ChatContents,
    /** ツールが動く場面 (呼び出し元メッセージなど) */
    context?: ToolContext,
  }): AsyncGenerator<AIEvent>,
  /** 履歴をクライアント側で持つバックエンド (OpenAI互換) のみ実装 */
  setSystemPrompt?(text: string): void,
}

export const PROVIDERS = ['rakutenai', 'openai'] as const;

export type ProviderName = typeof PROVIDERS[number];

export const isProviderName = (v: string): v is ProviderName =>
  (PROVIDERS as ReadonlyArray<string>).includes(v);
