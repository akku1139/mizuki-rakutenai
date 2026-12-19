// SPDX-License-Identifier: AGPL-3.0-or-later

/// 履歴をコンテキストウィンドウの予算に収める (auto-compact)。
///
/// 守ること:
/// - `assistant` の `tool_calls` と、それに答える `tool` メッセージの間で切らない
/// - 予算を超えたら、要約できなくても必ず縮める (縮めないと次のリクエストが 400 になり、
///   会話ごと捨てられる。実測: 1M のモデルに 1,885,392 トークンを送って 400)
///
/// 縮める順番は teapot と同じで、安いものから試す。
/// 1. 古いツール出力を削る (原文の頭は残る) — prune.ts
/// 2. 古い方を要約 1 通に置き換える — 切る位置は cuts.ts、文面は prompt.ts
/// 3. 要約できなければ、古い方から 1/3 ずつ捨てる — cuts.ts
///
/// 予算の決め方は budget.ts、トークンの数え方は tokens.ts。

import { log } from '../../../log.ts';
import type { History, Transcript } from '../transcript.ts';
import { dropCut, keepRecentCut } from './cuts.ts';
import { droppedMessage, stripAnalysis, summaryMessage } from './prompt.ts';
import { pruneOldToolResults } from './prune.ts';
import { contextTokens, safeCutPoint } from './tokens.ts';

/** 要約に連続で失敗したら、要約は諦めて捨てるだけにする (毎ターン無駄な呼び出しをしない) */
const MAX_COMPACT_FAILURES = 3;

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
    const pruned = pruneOldToolResults(this.#history, budget);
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

      const cut = keepRecentCut(this.#history, budget);
      if (cut <= 0) {
        // 直近の tool 交換しか残っておらず、履歴としてはもう削れない。
        // 保護範囲より前にもう無いなら、保護範囲も削る
        if (!pruneOldToolResults(this.#history, budget, 0)) return;
        continue;
      }
      // 残す側だけで予算を使い切っているなら、要約しても収まらない (要約を呼ぶと、
      // 1 件消したうえに要約の文面で逆に増える)。まず保護範囲も削り、それでも駄目なら捨てる
      const keptOverBudget = contextTokens(this.#history.slice(cut)) >= budget;
      if (keptOverBudget && pruneOldToolResults(this.#history, budget, 0) > 0) continue;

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
        removed = dropCut(this.#history, this.#used());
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
