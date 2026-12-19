// SPDX-License-Identifier: AGPL-3.0-or-later

/// バックグラウンドジョブの形 (管理パネルの API でも、この形のまま返す)。

import type { ProviderName } from '../ai/types.ts';

export type JobType = 'agent' | 'index';
export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface JobEvent {
  at: number;
  kind: 'log' | 'tool' | 'error' | 'text';
  text: string;
}

export interface Job {
  id: string;
  type: JobType;
  status: JobStatus;
  /** 実行する内容 (agent: 指示文、index: 対象チャンネルの直近 N 件を読む) */
  prompt?: string;
  channelId?: string;
  guildId?: string;
  provider?: ProviderName;
  /** index で読む件数 */
  limit?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: string;
  error?: string;
  usage?: { inputTokens: number, outputTokens: number, cachedInputTokens?: number };
  tools?: Record<string, number>;
  events: JobEvent[];
}

export interface JobRequest {
  type?: string;
  prompt?: string;
  channelId?: string;
  guildId?: string;
  provider?: string;
  limit?: number;
}

/** ジョブを実行した結果 */
export interface JobOutcome {
  text: string;
  usage?: { inputTokens: number, outputTokens: number, cachedInputTokens?: number };
  tools?: Record<string, number>;
  aborted?: boolean;
  error?: string;
}

/** 1 ジョブが持つイベントの数 (これ以上は捨てる) */
const MAX_EVENTS = 300;

/** ジョブの記録に 1 行足す (管理パネルに出る) */
export const event = (job: Job, kind: JobEvent['kind'], text: string): void => {
  if (job.events.length >= MAX_EVENTS) return;
  job.events.push({ at: Date.now(), kind, text: text.slice(0, 1_000) });
};
