// SPDX-License-Identifier: AGPL-3.0-or-later

/// OpenAI互換 (/v1/chat/completions) API を ChatSession インターフェースに適合させるアダプタ。
/// ツール (function calling) 対応。モデルがツール呼び出しを返した場合は実行して
/// 結果を送り返すループを内部で回す。
///
/// ここは会話の進め方だけを持つ。
/// - プロバイダごとの癖 (送る形、思考過程のフィールド) は wire.ts
/// - 履歴を予算に収める処理は compactor.ts
/// - 再試行は retry.ts

import OpenAI, { APIError } from 'openai';
import { log } from '../../log.ts';
import type { ToolContext } from '../tools/types.ts';
import type { AIEvent, ChatContents, ChatFile, ChatSession, ToolSpec } from '../types.ts';
import { COMPACT_INSTRUCTION, COMPACT_UPDATE_INSTRUCTION, type History } from './compact.ts';
import { budgetFor, Compactor, Transcript } from './compactor.ts';
import { fetchWithRetry } from './retry.ts';
import { readCompletion, type Completion, type ToolCall } from './stream.ts';
import {
  createSessionId, fileAsDataUrl, gatewayHeaders, reasoningKeyFor, requestShape, toWire, userContent,
  type ReasoningKey,
} from './wire.ts';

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

/**
 * 1 つのツール出力を履歴に積む上限 (文字)。compact はリクエストの前にしか走らないので、
 * 1 ラウンドで積む量を抑えないと、窓を超えて 400 になる (実測: 1M のモデルに 1,885,392 トークン)。
 */
const MAX_TOOL_RESULT_CHARS = 50_000;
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
      summarize: (old, previous) => this.#summarize(old, previous),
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

  /** 古い履歴を 1 通のメモに圧縮する。前回のメモがあれば更新させる (ツールは渡さない) */
  async #summarize(old: History, previous: string | undefined): Promise<string> {
    const response = await this.#client.chat.completions.create({
      model: this.#config.model,
      messages: [
        ...this.#wire(old),
        {
          role: 'user',
          content: (previous !== undefined ? `<conversation_checkpoint>\n${previous}\n</conversation_checkpoint>\n\n` : '')
            + COMPACT_INSTRUCTION
            + (previous !== undefined ? COMPACT_UPDATE_INSTRUCTION : ''),
        },
      ],
      stream: false,
    }, { timeout: REQUEST_TIMEOUT_MS });
    return response.choices?.[0]?.message?.content ?? '';
  }

  #error(code: unknown, what: string, err: unknown): AIEvent {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      type: 'error',
      code: String(code),
      message: `${what}: ${reason.slice(0, 500)}`,
      trace: { id: '-', url: `${this.#config.baseUrl}/chat/completions` },
      threadId: this.id,
    };
  }

  /**
   * 1 回分のリクエスト。モデルがツールを呼んだら実行して `true` を返す
   * (呼び出し側がもう一度生成させる)。返答が終わったら `false`。
   */
  async *#round(context: ToolContext | undefined): AsyncGenerator<AIEvent, boolean> {
    await this.#compactor.run();

    const messages = this.#wire(this.#transcript.messages);
    // MCP のサーバーは再接続でツールが増減するので、毎リクエストで引き直す
    const definitions = this.#tools === undefined
      ? []
      : typeof this.#tools.definitions === 'function' ? this.#tools.definitions() : this.#tools.definitions;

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
      this.#transcript.messages.push({
        role: 'assistant',
        content: text || null,
        reasoning,
        tool_calls: calls.map(c => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: c.arguments || '{}' },
        })),
      });
      for (const call of calls) yield* this.#runTool(call, context);
      return true;
    }

    if (text.trim() !== '') {
      this.#transcript.messages.push({ role: 'assistant', content: text, reasoning });
    } else if (completion.finishReason === 'tool_calls') {
      // finish_reason だけ tool_calls で中身が空のケース。ユーザーの発言は残す
      // (空の assistant は送信時に wire.ts が落とす)
      this.#transcript.messages.push({ role: 'assistant', content: null, reasoning });
    } else if (!this.#transcript.ranTool) {
      // 空応答。ツールを実行したターンは、その呼び出しと結果を残す (次のリクエストで
      // モデルが「何を調べたか」を失う)。何も起きていないターンだけ巻き戻す
      this.#transcript.rollback();
    }

    if (usage !== undefined) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: usage.prompt_tokens ?? 0,
          outputTokens: usage.completion_tokens ?? 0,
          cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
        },
      };
    }
    yield { type: 'done', messageIds: [this.id] };
    return false;
  }

  /** ツールを 1 つ実行し、結果を履歴に積む */
  async *#runTool(call: ToolCall, context: ToolContext | undefined): AsyncGenerator<AIEvent> {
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
      data: { name: call.name, description: explain ?? '', groupId: this.id },
    };

    let result: [true, unknown] | [false, { error: string }];
    try {
      result = this.#tools !== undefined
        ? await this.#tools.execute(call.name, args, context)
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
    this.#transcript.pushToolResult(call.id, raw.length > MAX_TOOL_RESULT_CHARS
      ? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[ツール出力が長いため ${(raw.length - MAX_TOOL_RESULT_CHARS).toLocaleString()} 文字を省略しました]`
      : raw);
  }
}
