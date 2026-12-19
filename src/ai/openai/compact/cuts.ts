// SPDX-License-Identifier: AGPL-3.0-or-later

/// 履歴をどこで切るか (ここより前を要約するか捨てる) を決める。
/// どちらも `safeCutPoint` を通すので、tool 呼び出しとその結果の間では切らない。

import type { History } from '../transcript.ts';
import { estimateTokens, safeCutPoint } from './tokens.ts';

/** compact のあと、生のまま残す直近のトークン数 */
const KEEP_RECENT_TOKENS = 15_000;
/**
 * 要約できないときの最後の手段で、古い方から捨てる割合 (全体のトークンに対する)。
 * 予算は窓の 75% なので、1/3 捨てれば必ず予算の下に戻る (2/3 = 67% < 75%)。
 * 一度に全部捨てず、足りなければまた 1/3 ずつ捨てる。
 */
const DROP_SHARE = 1 / 3;

/**
 * 要約できないときに捨てる位置。古い方から全体 (`used` トークン) の 1/3 ぶんを落とす。
 * tool 呼び出しの対応は割らない (safeCutPoint)。
 */
export const dropCut = (history: History, used: number): number => {
  const target = Math.max(1, Math.floor(used * DROP_SHARE));
  let dropped = 0;
  let cut = -1;
  for (let i = 0; i < history.length; i++) {
    dropped += estimateTokens([history[i]!]);
    if (dropped < target) continue;
    cut = i + 1;
    break;
  }
  // 1 通だけで 1/3 を超えるような巨大なメッセージなら、その 1 通を捨てる
  if (cut < 0) cut = history.length - 1;
  // 全部捨てない (最後の 1 通は必ず残す)
  cut = Math.min(cut, history.length - 1);
  return safeCutPoint(history, cut);
};

/** 直近を生のまま残す位置。tool 呼び出しの対応は割らない */
export const keepRecentCut = (history: History, budget: number): number => {
  const keepTokens = Math.min(KEEP_RECENT_TOKENS, Math.max(1, Math.floor(budget / 4)));
  let cut = -1;
  let kept = 0;
  for (let i = history.length - 1; i >= 1; i--) {
    kept += estimateTokens([history[i]!]);
    if (kept > keepTokens) break;
    cut = i;
  }
  // 直近の 1 通だけで予算を使い切るような巨大なメッセージでも、必ず前進させる
  if (cut < 1) cut = history.length - 1;
  return safeCutPoint(history, cut);
};
