// SPDX-License-Identifier: AGPL-3.0-or-later

/// AI ツールの型。

import type { Message, OmitPartialGroupDMChannel } from 'discord.js';

/**
 * ツールが動く場面。
 *
 * Discord での応答では、話しかけてきたメッセージがある。管理パネルのジョブには
 * メッセージが無いので、メッセージを前提にするツール (履歴の取得や検索) は使えない。
 * 記憶だけは、サーバーが分かれば使える。
 */
export interface ToolContext {
  /** 呼び出し元のメッセージ (チャンネルやクライアントの解決に使う)。ジョブには無い */
  msg?: OmitPartialGroupDMChannel<Message<boolean>>,
  /** 記憶の単位になるサーバー。メッセージが無いときに使う */
  guildId?: string,
}

/** メッセージのある場面 */
export type MessageContext = ToolContext & Required<Pick<ToolContext, 'msg'>>;

export type AIToolError = { error: string } & Record<string, unknown>;

/** ツールの実行結果。成功値はそのままモデルへJSONとして渡される */
export type AIToolResult = [true, unknown] | [false, AIToolError];

export interface AITool {
  description: string,
  parametersJsonSchema: Record<string, unknown>,
  execute(args: Record<string, unknown>, context: ToolContext): Promise<AIToolResult>,
}

/** メッセージが無い場面で、メッセージを前提にするツールが返すエラー */
export const NEEDS_MESSAGE: AIToolResult = [false, { error: 'このツールは Discord の会話の中でだけ使えます' }];

export const hasMessage = (context: ToolContext): context is MessageContext => context?.msg !== undefined;

export const errText = (err: unknown): AIToolError => ({
  error: 'エラーが発生しました\n' + (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
});
