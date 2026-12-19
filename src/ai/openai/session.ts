// SPDX-License-Identifier: AGPL-3.0-or-later

/// OpenAI互換 (/v1/chat/completions) API を ChatSession インターフェースに適合させるアダプタ。
/// ツール (function calling) 対応。モデルがツール呼び出しを返した場合は実行して
/// 結果を送り返すループを内部で回す。
///
/// ここは会話の進め方だけを持つ。
/// - 履歴と、その不変条件は transcript.ts
/// - ツールの実行は tool-run.ts
/// - ストリームの読み取りは stream.ts
/// - プロバイダごとの癖 (送る形、思考過程のフィールド) は wire.ts
/// - 履歴を予算に収める処理は compact/
/// - 再試行は retry.ts

import OpenAI, { APIError } from 'openai';
import { log } from '../../log.ts';
import type { ToolContext } from '../tools/types.ts';
import type { AIEvent, ChatContents, ChatFile, ChatSession, ToolSpec } from '../types.ts';
import { budgetFor } from './compact/budget.ts';
import { Compactor } from './compact/mod.ts';
import { requestSummary } from './compact/summarize.ts';
import type { OpenAICompatConfig } from './config.ts';
import { errorEvent, usageEvent } from './events.ts';
import { fetchWithRetry } from './retry.ts';
import { readCompletion, type Completion } from './stream.ts';
import { runTool, toolDefinitions } from './tool-run.ts';
import { Transcript, type History } from './transcript.ts';
import {
  createSessionId, fileAsDataUrl, gatewayHeaders, reasoningKeyFor, requestShape, toWire, userContent,
  type ReasoningKey,
} from './wire.ts';

const REQUEST_TIMEOUT_MS = 120_000;

export class OpenAICompatChat implements ChatSession {
  readonly label: string;
  readonly id: string;

  readonly #config: OpenAICompatConfig;
  readonly #client: OpenAI;
  readonly #tools: ToolSpec | undefined;
  readonly #transcript = new Transcript();
  readonly #compactor: Compactor;
  readonly #reasoningKey: ReasoningKey;
  #systemPrompt = '';
  /** システムプロンプトの末尾に足す、サーバーとチャンネルの説明 */
  #serverContext = '';
  /**
   * このセッションでモデルが思考過程を返したか。
   * 思考過程を返すモデルには、ツール呼び出しを含む assistant メッセージに
   * `reasoning_content` を必須にするものがあるので、一度でも返したら
   * ツール呼び出しの直前には (空でも) 必ず付ける。
   */
  #modelReasons = false;

  constructor(config: OpenAICompatConfig, tools?: ToolSpec) {
    this.#config = config;
    this.#tools = tools;
    this.id = createSessionId();
    this.label = config.model;
    this.#reasoningKey = reasoningKeyFor(config.baseUrl);
    this.#client = new OpenAI({
      baseURL: config.baseUrl,
      apiKey: config.apiKey,
      // 再試行 (429 と上流の一時障害) は retry.ts に一本化する。
      // SDK 側にも再試行があるので、二重に再送しないよう向こうは止める。
      maxRetries: 0,
      fetch: (url, init) => fetchWithRetry(() => fetch(url, init)),
      defaultHeaders: gatewayHeaders(this.id),
    });
    this.#compactor = new Compactor(this.#transcript, {
      budget: budgetFor(config),
      summarize: (old, previous) => requestSummary(this.#client, {
        model: config.model, messages: this.#wire(old), previous, timeoutMs: REQUEST_TIMEOUT_MS,
      }),
    });
  }

  setSystemPrompt(text: string): void {
    this.#systemPrompt = text;
  }

  /**
   * サーバー/チャンネルの文脈をシステムプロンプトに追記する。
   * `setSystemPrompt` とどちらを先に呼んでも残るよう、本体とは別に持つ。
   */
  setServerContext(guildName: string, channelName: string): void {
    this.#serverContext = `\nあなたが参加してるサーバーは "${guildName}"、チャンネルは "${channelName}" です。`;
  }

  uploadFile(opts: { file: File, isImage?: boolean }): Promise<ChatFile> {
    return fileAsDataUrl(opts.file, opts.isImage ?? false);
  }

  async *sendMessage(message: {
    mode?: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ',
    contents: ChatContents,
    context?: ToolContext,
  }): AsyncGenerator<AIEvent> {
    this.#transcript.beginTurn(userContent(message.contents));
    // モデルがツールを呼ぶ限り、結果を返してもう一度生成させる (回数の上限は無い)
    while (yield* this.#round(message.context)) { /* 次のラウンドへ */ }
  }

  #wire(history: History): OpenAI.Chat.ChatCompletionMessageParam[] {
    return toWire(history, {
      systemPrompt: this.#systemPrompt + this.#serverContext,
      reasoningKey: this.#reasoningKey,
      modelReasons: this.#modelReasons,
    });
  }

  #error(code: unknown, what: string, err: unknown): AIEvent {
    return errorEvent({ code, what, err, baseUrl: this.#config.baseUrl, sessionId: this.id });
  }

  /**
   * 1 回分のリクエスト。モデルがツールを呼んだら実行して `true` を返す
   * (呼び出し側がもう一度生成させる)。返答が終わったら `false`。
   */
  async *#round(context: ToolContext | undefined): AsyncGenerator<AIEvent, boolean> {
    await this.#compactor.run();

    const messages = this.#wire(this.#transcript.messages);
    // MCP のサーバーは再接続でツールが増減するので、毎リクエストで引き直す
    const definitions = toolDefinitions(this.#tools);

    let stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
    try {
      stream = await this.#client.chat.completions.create({
        model: this.#config.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(definitions.length > 0 ? { tools: definitions as unknown as OpenAI.Chat.ChatCompletionTool[] } : {}),
      }, { timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
      // 失敗時は履歴を汚さない
      this.#transcript.rollback();
      const status = (err as APIError)?.status ?? '-';
      if (Number(status) === 400) log('openai: 400 のリクエスト形:', requestShape(messages));
      yield this.#error(status, 'OpenAI-compat API error', err);
      return false;
    }

    let completion: Completion;
    const reading = readCompletion(stream);
    try {
      for (;;) {
        const step = await reading.next();
        if (step.done) { completion = step.value; break; }
        if (step.value.type === 'reasoning-start') this.#modelReasons = true;
        yield step.value;
      }
    } catch (err) {
      // ストリーム中断時も履歴を汚さない
      this.#transcript.rollback();
      const status = (err as APIError)?.status ?? (err as APIError)?.code ?? '-';
      yield this.#error(status, 'OpenAI-compat API error (stream)', err);
      return false;
    } finally {
      // 途中で止められたら (ジョブの中断など)、読み取りを閉じてプロバイダへの接続を切る
      await reading.return(undefined as never).catch(() => {});
    }

    const { text, calls, usage } = completion;
    const reasoning = completion.reasoning || undefined;
    if (usage !== undefined) this.#compactor.reportedTokens = usage.prompt_tokens ?? undefined;

    if (calls.length > 0) {
      // アシスタントのツール呼び出しを履歴に積み、その結果を必ず対にして積む
      this.#transcript.pushToolCalls(text, reasoning, calls);
      const run = { tools: this.#tools, context, sessionId: this.id, transcript: this.#transcript };
      for (const call of calls) yield* runTool(call, run);
      return true;
    }
    this.#transcript.endTurn(text, reasoning, completion.finishReason);

    if (usage !== undefined) yield usageEvent(usage);
    yield { type: 'done', messageIds: [this.id] };
    return false;
  }
}
