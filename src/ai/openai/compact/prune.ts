// SPDX-License-Identifier: AGPL-3.0-or-later

/// 縮める手段その 1: 古いツール出力を削る。要約よりずっと安く、原文の頭は残る。

import { log } from '../../../log.ts';
import type { History } from '../transcript.ts';
import { estimateTokens } from './tokens.ts';

/** これより短いツール出力は削らない */
const PRUNE_MIN_CHARS = 3_000;
/** 削るときに残す先頭の文字数 */
const PRUNE_KEEP_CHARS = 400;
/** 出力が長いだけで、消しても会話が続くツール (teapot の `PRUNABLE_TOOLS` の mizuki 版) */
const PRUNABLE_TOOLS = new Set([
  'fetch_message', 'fetch_messages_history', 'search_messages',
  'wikipedia_search', 'wikipedia_read', 'read_web', 'search_web', 'run_tool',
]);

/**
 * 古いツール出力を削る (teapot の `maybePrune` の移植)。
 * 直近 (予算の `protectShare` 倍のトークン) は触らない。削った件数を返す。
 *
 * teapot は保護範囲を `budget * 2` 文字で数えるが、それは英語 (4 文字 / トークン) 前提で、
 * 日本語 (1.2 トークン / 文字) だと全履歴が保護範囲に入って 1 件も削れない。
 * ここではトークンで数える。
 */
export const pruneOldToolResults = (history: History, budget: number, protectShare = 1): number => {
  const protectTokens = budget * protectShare;
  let seen = 0;
  let boundary = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    seen += estimateTokens([history[i]!]);
    boundary = i;
    if (seen >= protectTokens) break;
  }

  // tool メッセージには名前が無いので、呼び出し元の assistant から引く
  const callerTool = new Map<string, string>();
  for (const message of history) {
    const calls = (message as { tool_calls?: Array<{ id: string, function: { name: string } }> }).tool_calls;
    for (const call of calls ?? []) callerTool.set(call.id, call.function.name);
  }

  let count = 0;
  let saved = 0;
  for (let i = 0; i < boundary; i++) {
    const message = history[i]!;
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
};
