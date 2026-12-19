// SPDX-License-Identifier: AGPL-3.0-or-later

/// 会話の履歴と、それをコンテキストウィンドウの予算に収める処理。
///
/// 守ること:
/// - 履歴の先頭は必ず `user` メッセージ
/// - `assistant` の `tool_calls` と、それに答える `tool` メッセージの間で切らない
/// - 予算を超えたら、要約できなくても必ず縮める (縮めないと次のリクエストが 400 になり、
///   会話ごと捨てられる。実測: 1M のモデルに 1,885,392 トークンを送って 400)
///
/// 縮める順番は teapot と同じで、安いものから試す。
/// 1. 古いツール出力を削る (原文の頭は残る)
/// 2. 古い方を要約 1 通に置き換える
/// 3. 要約できなければ、古い方から 1/3 ずつ捨てる

import { log } from '../../log.ts';
import {
  contextTokens, droppedMessage, estimateTokens, safeCutPoint, stripAnalysis, summaryMessage, type History,
} from './compact.ts';
import { contextLengthFor, fetchModelListCached } from './model-meta.ts';

/** コンテキストウィンドウが分からないときの想定値 */
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** この割合まで使ったら auto-compact する */
const COMPACT_AT_SHARE = 0.75;
/** compact のあと、生のまま残す直近のトークン数 */
const KEEP_RECENT_TOKENS = 15_000;
/** 要約に連続で失敗したら、要約は諦めて捨てるだけにする (毎ターン無駄な呼び出しをしない) */
const MAX_COMPACT_FAILURES = 3;
/** これより短いツール出力は削らない */
const PRUNE_MIN_CHARS = 3_000;
/** 削るときに残す先頭の文字数 */
const PRUNE_KEEP_CHARS = 400;
/**
 * 要約できないときの最後の手段で、古い方から捨てる割合 (全体のトークンに対する)。
 * 予算は窓の 75% なので、1/3 捨てれば必ず予算の下に戻る (2/3 = 67% < 75%)。
 * 一度に全部捨てず、足りなければまた 1/3 ずつ捨てる。
 */
const DROP_SHARE = 1 / 3;
/** 出力が長いだけで、消しても会話が続くツール (teapot の `PRUNABLE_TOOLS` の mizuki 版) */
const PRUNABLE_TOOLS = new Set([
  'fetch_message', 'fetch_messages_history', 'search_messages',
  'wikipedia_search', 'wikipedia_read', 'read_web', 'search_web', 'run_tool',
]);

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
}

export interface WindowConfig {
  baseUrl: string,
  apiKey: string,
  model: string,
  /** 設定で決めたコンテキストウィンドウ。未指定ならモデルカタログから引く */
  contextWindowTokens?: number,
}

/**
 * auto-compact の予算 (コンテキストウィンドウの 75%) を返す関数を作る。
 * ウィンドウは 設定 > モデルカタログ > 既定 (128k) の順で決める。
 * カタログは 1 セッションにつき 1 回だけ引く (DB 自体は model-meta 側でキャッシュされる)。
 */
export const budgetFor = (config: WindowConfig): (() => Promise<number>) => {
  let catalog: Promise<number | undefined> | undefined;
  let loggedSource: string | undefined;

  const contextWindow = async (): Promise<{ tokens: number, source: 'config' | 'catalog' | 'default' }> => {
    const configured = config.contextWindowTokens;
    if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
      return { tokens: configured, source: 'config' };
    }
    catalog ??= fetchModelListCached(config.baseUrl, config.apiKey)
      .then(list => contextLengthFor(list, config.model))
      .catch(() => undefined);
    const tokens = await catalog;
    if (tokens !== undefined && Number.isFinite(tokens) && tokens > 0) return { tokens, source: 'catalog' };
    return { tokens: DEFAULT_CONTEXT_WINDOW_TOKENS, source: 'default' };
  };

  // 最初のリクエストでカタログ待ちにならないよう、先に引き始めておく
  if (config.contextWindowTokens === undefined) void contextWindow();

  return async () => {
    const { tokens, source } = await contextWindow();
    const budget = Math.round(tokens * COMPACT_AT_SHARE);
    // 出どころが変わったときだけログに出す
    if (loggedSource !== source) {
      loggedSource = source;
      log(`compact: コンテキストウィンドウ ${tokens.toLocaleString()} トークン (${source}) → 予算 ${budget.toLocaleString()}`);
    }
    return budget;
  };
};

export interface CompactorOptions {
  /** 予算 (トークン)。0 以下なら何もしない */
  budget(): Promise<number>,
  /** 古い履歴を 1 通のメモに圧縮する。前回のメモがあれば更新させる。失敗は throw でよい */
  summarize(old: History, previous: string | undefined): Promise<string>,
}

export class Compactor {
  readonly #transcript: Transcript;
  readonly #options: CompactorOptions;
  /** API が返した直近の入力トークン数 (推定より正確なので、あればこちらで判断する) */
  reportedTokens: number | undefined;
  /** 直近の要約。次の compact はこれを更新する */
  #lastSummary: string | undefined;
  /** 要約に連続で失敗した回数 */
  #failures = 0;
  /** 最後に compact したあとの履歴の長さ (無進捗での再 compact を避ける) */
  #compactedAtLen = 0;

  constructor(transcript: Transcript, options: CompactorOptions) {
    this.#transcript = transcript;
    this.#options = options;
  }

  get #history(): History {
    return this.#transcript.messages;
  }

  #used(): number {
    return contextTokens(this.#history, this.reportedTokens);
  }

  /**
   * コンテキストが予算を超えていたら縮める。リクエストのたびに、送る前に呼ぶ
   * (ツールを大量に呼ぶターンは 1 回で窓を食い潰すので、ターンの頭だけでは足りない)。
   */
  async run(): Promise<void> {
    const budget = await this.#options.budget();
    if (budget <= 0) return;
    if (this.#history.length <= this.#compactedAtLen) return;
    if (this.#used() < budget) return;

    // 1) まず古いツール出力を削る。要約よりずっと安く、原文の頭は残る (teapot の maybePrune)
    const pruned = this.#pruneOldToolResults(budget);
    if (pruned > 0 && this.#used() < budget) {
      this.#compactedAtLen = this.#history.length;
      return;
    }

    // 2) それでも足りなければ、古い方を要約 1 通に置き換える。
    //    要約に失敗しても、捨ててでも必ず予算に収める。
    //    回数では打ち切らない (打ち切ると、そのターンの残りが無防備になる)
    for (;;) {
      const before = this.#used();
      if (before < budget) return;
      const lengthBefore = this.#history.length;

      const cut = this.#keepRecentCut(budget);
      if (cut <= 0) {
        // 直近の tool 交換しか残っておらず、履歴としてはもう削れない。
        // 保護範囲より前にもう無いなら、保護範囲も削る
        if (!this.#pruneOldToolResults(budget, 0)) return;
        continue;
      }
      // 残す側だけで予算を使い切っているなら、要約しても収まらない (要約を呼ぶと、
      // 1 件消したうえに要約の文面で逆に増える)。まず保護範囲も削り、それでも駄目なら捨てる
      const keptOverBudget = contextTokens(this.#history.slice(cut)) >= budget;
      if (keptOverBudget && this.#pruneOldToolResults(budget, 0) > 0) continue;

      const summarizable = !keptOverBudget && this.#failures < MAX_COMPACT_FAILURES;
      const { summary, cut: appliedCut } = summarizable
        ? await this.#summarizeWithShrink(cut)
        : { summary: '', cut };

      let removed: number;
      if (summary !== '') {
        this.#lastSummary = summary;
        this.#failures = 0;
        removed = appliedCut;
        this.#transcript.replace([
          { role: 'user', content: summaryMessage(summary, removed) },
          ...this.#history.slice(removed),
        ]);
      } else {
        // 要約できなかった (または連続失敗で諦めた)。要約の代わりに、古い方から
        // 全体の 1/3 を捨てる (足りなければループでもう 1/3)。直近は残るので、
        // 会話の流れはできるだけ保つ
        removed = this.#dropCut();
        if (removed <= 0) return;
        this.#transcript.replace([
          { role: 'user', content: droppedMessage(removed) },
          ...this.#history.slice(removed),
        ]);
      }

      this.#compactedAtLen = this.#history.length;
      this.reportedTokens = undefined;
      log(`compact: ${removed} 件を${summary === '' ? '破棄' : '要約'} (${before} → ${contextTokens(this.#history)})`);
      if (this.#history.length >= lengthBefore) return;
    }
  }

  /**
   * 古いツール出力を削る (teapot の `maybePrune` の移植)。
   * 直近 (予算の `protectShare` 倍のトークン) は触らない。削った件数を返す。
   *
   * teapot は保護範囲を `budget * 2` 文字で数えるが、それは英語 (4 文字 / トークン) 前提で、
   * 日本語 (1.2 トークン / 文字) だと全履歴が保護範囲に入って 1 件も削れない。
   * ここではトークンで数える。
   */
  #pruneOldToolResults(budget: number, protectShare = 1): number {
    const protectTokens = budget * protectShare;
    let seen = 0;
    let boundary = this.#history.length;
    for (let i = this.#history.length - 1; i >= 0; i--) {
      seen += estimateTokens([this.#history[i]!]);
      boundary = i;
      if (seen >= protectTokens) break;
    }

    // tool メッセージには名前が無いので、呼び出し元の assistant から引く
    const callerTool = new Map<string, string>();
    for (const message of this.#history) {
      const calls = (message as { tool_calls?: Array<{ id: string, function: { name: string } }> }).tool_calls;
      for (const call of calls ?? []) callerTool.set(call.id, call.function.name);
    }

    let count = 0;
    let saved = 0;
    for (let i = 0; i < boundary; i++) {
      const message = this.#history[i]!;
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const name = callerTool.get(message.tool_call_id) ?? '';
      if (!PRUNABLE_TOOLS.has(name) && !name.startsWith('mcp__')) continue;
      if (message.content.length <= PRUNE_MIN_CHARS) continue;
      const length = message.content.length;
      saved += length - PRUNE_KEEP_CHARS;
      message.content = `${message.content.slice(0, PRUNE_KEEP_CHARS)}\n…[pruned ${length.toLocaleString()} bytes of ${name || 'tool'} output]`;
      count++;
    }
    if (count > 0) log(`compact: 古いツール出力 ${count} 件を削った (${saved.toLocaleString()} 文字)`);
    return count;
  }

  /**
   * 要約できないときに捨てる位置。古い方から全体の 1/3 のトークンぶんを落とす。
   * tool 呼び出しの対応は割らない (safeCutPoint)。
   */
  #dropCut(): number {
    const target = Math.max(1, Math.floor(this.#used() * DROP_SHARE));
    let dropped = 0;
    let cut = -1;
    for (let i = 0; i < this.#history.length; i++) {
      dropped += estimateTokens([this.#history[i]!]);
      if (dropped < target) continue;
      cut = i + 1;
      break;
    }
    // 1 通だけで 1/3 を超えるような巨大なメッセージなら、その 1 通を捨てる
    if (cut < 0) cut = this.#history.length - 1;
    // 全部捨てない (最後の 1 通は必ず残す)
    cut = Math.min(cut, this.#history.length - 1);
    return safeCutPoint(this.#history, cut);
  }

  /** 直近を生のまま残す位置。tool 呼び出しの対応は割らない */
  #keepRecentCut(budget: number): number {
    const keepTokens = Math.min(KEEP_RECENT_TOKENS, Math.max(1, Math.floor(budget / 4)));
    let cut = -1;
    let kept = 0;
    for (let i = this.#history.length - 1; i >= 1; i--) {
      kept += estimateTokens([this.#history[i]!]);
      if (kept > keepTokens) break;
      cut = i;
    }
    // 直近の 1 通だけで予算を使い切るような巨大なメッセージでも、必ず前進させる
    if (cut < 1) cut = this.#history.length - 1;
    return safeCutPoint(this.#history, cut);
  }

  /**
   * 古い方を要約する。窓に収まらず失敗したら、対象を 6 割に縮めて 1 回だけやり直す
   * (teapot の `SUMMARIZE_SHRINK`)。それでも駄目なら空文字を返し、呼び出し側が捨てる。
   */
  async #summarizeWithShrink(cut: number): Promise<{ summary: string, cut: number }> {
    let attemptCut = cut;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const summary = stripAnalysis(await this.#options.summarize(this.#history.slice(0, attemptCut), this.#lastSummary));
        if (summary !== '') return { summary, cut: attemptCut };
      } catch (err) {
        log('compact: summarize failed:', err instanceof Error ? err.message : err);
      }
      const smaller = safeCutPoint(this.#history, Math.max(1, Math.floor(attemptCut * 0.6)));
      if (smaller <= 0 || smaller >= attemptCut) break;
      attemptCut = smaller;
    }
    this.#failures += 1;
    return { summary: '', cut: attemptCut };
  }
}
