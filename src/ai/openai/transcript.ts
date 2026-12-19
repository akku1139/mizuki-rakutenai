// SPDX-License-Identifier: AGPL-3.0-or-later

/// 会話の履歴。履歴の不変条件は、このファイルの `Transcript` が守る。
///
/// 守ること (`tests/openai-history.test.ts` が見ている):
/// - 履歴の先頭は必ず `user` メッセージ
/// - `assistant` の `tool_calls` には、必ず対応する `tool` メッセージを積む
///   (ツールが例外を投げても、エラーを `tool` の本文にして積む)
/// - ツールが何もしていないターンが空の返答で終わったときだけ、ターンの前まで巻き戻す
///
/// 履歴を縮める処理は compact/ にある。

import type OpenAI from 'openai';

/** 履歴に積む形 (reasoning は再送用の内部フィールド) */
export type History = Array<OpenAI.Chat.ChatCompletionMessageParam & { reasoning?: string }>;

/**
 * 1 ターン (ユーザーの発言から、モデルの返答が終わるまで) を単位に巻き戻せる履歴。
 * 失敗や空の返答で履歴を汚さないために使う。
 */
export class Transcript {
  messages: History = [];
  /** このターンを始める前の履歴 */
  #beforeTurn: History = [];
  #ranTool = false;

  beginTurn(content: Extract<History[number], { role: 'user' }>['content']): void {
    this.#beforeTurn = [...this.messages];
    this.#ranTool = false;
    this.messages.push({ role: 'user', content });
  }

  /** ツールの結果を積む。呼び出し元の assistant メッセージは先に積んでおくこと */
  pushToolResult(toolCallId: string, content: string): void {
    this.messages.push({ role: 'tool', content, tool_call_id: toolCallId });
    this.#ranTool = true;
  }

  /** このターンでツールを実行したか */
  get ranTool(): boolean {
    return this.#ranTool;
  }

  /** このターンを無かったことにする */
  rollback(): void {
    this.messages = this.#beforeTurn;
  }

  /**
   * compact で書き換えた履歴に差し替える。
   * ターンを始める前の履歴はもう無いので、巻き戻し先も今の履歴に付け替える。
   */
  replace(messages: History): void {
    this.messages = messages;
    this.#beforeTurn = [...messages];
  }

  /**
   * モデルのツール呼び出しを積む。
   * このあと、呼び出し 1 つにつき必ず `pushToolResult` で結果を積むこと (対応が切れると 400)。
   */
  pushToolCalls(text: string, reasoning: string | undefined, calls: ReadonlyArray<{ id: string, name: string, arguments: string }>): void {
    this.messages.push({
      role: 'assistant',
      content: text || null,
      reasoning,
      tool_calls: calls.map(c => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: c.arguments || '{}' },
      })),
    });
  }

  /** ツール呼び出しの無い返答で、このターンを終える */
  endTurn(text: string, reasoning: string | undefined, finishReason: string | undefined): void {
    if (text.trim() !== '') {
      this.messages.push({ role: 'assistant', content: text, reasoning });
    } else if (finishReason === 'tool_calls') {
      // finish_reason だけ tool_calls で中身が空のケース。ユーザーの発言は残す
      // (空の assistant は送信時に wire.ts が落とす)
      this.messages.push({ role: 'assistant', content: null, reasoning });
    } else if (!this.#ranTool) {
      // 空応答。ツールを実行したターンは、その呼び出しと結果を残す (次のリクエストで
      // モデルが「何を調べたか」を失う)。何も起きていないターンだけ巻き戻す
      this.rollback();
    }
  }
}
