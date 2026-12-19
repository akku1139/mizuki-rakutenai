// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネルから発行するバックグラウンドジョブ。
///
/// Discord にメッセージを送らずにエージェントループを回す (`src/ai/agent.ts` の共通実装)。
/// 出力は捨てずにジョブへ記録し、管理パネルから状態・ログ・結果を読めるようにする。
///
/// ジョブは 1 本ずつ順番に走らせる (同時に走るとモデルの枠と記憶の書き込みがぶつかる)。
/// 実行中のジョブは中断でき、`AbortSignal` でループを抜けてストリームを閉じる。
///
/// ここはジョブの待ち行列 (発行・順番・中断・一覧)。1 本の実行は run.ts、ジョブの形は types.ts。

import { isProviderName, type ProviderName } from '../ai/types.ts';
import { settings } from '../config.ts';
import { error, log, warn } from '../log.ts';
import { runJob } from './run.ts';
import { event, type Job, type JobOutcome, type JobRequest, type JobType } from './types.ts';

/** 保持するジョブの数 (古いものから消える) */
const MAX_JOBS = 100;

const jobs: Job[] = [];
let counter = 0;
/** 実行中のジョブを中断するためのコントローラ (ジョブの id ごと) */
const controllers = new Map<string, AbortController>();
const queue: Job[] = [];
/** 実行中・待機中が無くなったら解決する待ち行列 (終了処理とテスト用) */
const idleWaiters: Array<() => void> = [];

const notifyIdle = (): void => {
  if (runningCount() > 0 || queue.length > 0) return;
  for (const resolve of idleWaiters.splice(0)) resolve();
};

/** 実行中と待機中のジョブが無くなるまで待つ */
export const whenIdle = (): Promise<void> =>
  (runningCount() === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>(resolve => { idleWaiters.push(resolve); }));

const concurrency = (): number => settings.admin.jobConcurrency();

const runningCount = (): number => jobs.filter(j => j.status === 'running').length;

const asType = (value: unknown): JobType => (value === 'index' ? 'index' : 'agent');

const asProvider = (value: unknown): ProviderName | undefined =>
  typeof value === 'string' && isProviderName(value) ? value : undefined;

const finish = (job: Job, outcome: JobOutcome): void => {
  job.finishedAt = Date.now();
  if (outcome.aborted === true || job.status === 'cancelled') {
    job.status = 'cancelled';
    return;
  }
  if (outcome.error !== undefined) {
    job.status = 'error';
    job.error = outcome.error;
    return;
  }
  job.status = 'done';
  job.result = outcome.text;
  if (outcome.usage !== undefined) job.usage = outcome.usage;
  if (outcome.tools !== undefined) job.tools = outcome.tools;
};

const pump = (): void => {
  while (runningCount() < concurrency() && queue.length > 0) {
    const job = queue.shift()!;
    job.status = 'running';
    job.startedAt = Date.now();
    const controller = new AbortController();
    controllers.set(job.id, controller);
    log(`job ${job.id}: start (${job.type}${job.channelId !== undefined ? `, channel ${job.channelId}` : ''})`);

    void (async () => {
      let outcome: JobOutcome;
      try {
        outcome = await runJob(job, controller.signal);
      } catch (e) {
        outcome = { text: '', error: e instanceof Error ? e.message : String(e) };
      }
      finish(job, outcome);
      controllers.delete(job.id);
      if (job.status === 'error') error(`job ${job.id}: ${job.error}`);
      else log(`job ${job.id}: ${job.status}${job.usage !== undefined ? ` (${job.usage.inputTokens} in / ${job.usage.outputTokens} out)` : ''}`);
      pump();
      notifyIdle();
    })();
  }
};

export const enqueueJob = (request: JobRequest): Job => {
  const job: Job = {
    id: `job-${++counter}`,
    type: asType(request.type),
    status: 'queued',
    createdAt: Date.now(),
    events: [],
    ...(request.prompt !== undefined && request.prompt !== '' ? { prompt: request.prompt.slice(0, 8_000) } : {}),
    ...(request.channelId !== undefined && request.channelId !== '' ? { channelId: request.channelId } : {}),
    ...(request.guildId !== undefined && request.guildId !== '' ? { guildId: request.guildId } : {}),
    ...(asProvider(request.provider) !== undefined ? { provider: asProvider(request.provider)! } : {}),
    ...(typeof request.limit === 'number' && Number.isFinite(request.limit) ? { limit: Math.max(1, Math.min(Math.floor(request.limit), 200)) } : {}),
  };
  jobs.push(job);
  while (jobs.length > MAX_JOBS) {
    const removable = jobs.findIndex(j => j.status === 'done' || j.status === 'error' || j.status === 'cancelled');
    if (removable < 0) break;
    jobs.splice(removable, 1);
  }
  queue.push(job);
  pump();
  return job;
};

/** 実行中 / 待機中のジョブを止める */
export const cancelJob = (id: string): boolean => {
  const job = jobs.find(j => j.id === id);
  if (job === undefined) return false;
  const queuedAt = queue.findIndex(j => j.id === id);
  if (queuedAt >= 0) {
    queue.splice(queuedAt, 1);
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    event(job, 'log', '実行前に取り消しました');
    return true;
  }
  const controller = controllers.get(id);
  if (job.status !== 'running' || controller === undefined) return false;
  event(job, 'log', '中断しました');
  controller.abort();
  return true;
};

/** 終わったジョブを一覧から消す */
export const clearFinishedJobs = (): number => {
  const before = jobs.length;
  for (let i = jobs.length - 1; i >= 0; i--) {
    if (jobs[i]!.status !== 'running' && jobs[i]!.status !== 'queued') jobs.splice(i, 1);
  }
  return before - jobs.length;
};

export const listJobs = (): Job[] => [...jobs].reverse();

export const getJob = (id: string): Job | undefined => jobs.find(j => j.id === id);

/** 管理パネル向けの要約 */
export const jobSummary = () => ({
  running: runningCount(),
  queued: queue.length,
  concurrency: concurrency(),
});

if (concurrency() > 1) warn('admin.jobConcurrency > 1: ジョブが並行します (記憶の書き込みが競合しえます)');
