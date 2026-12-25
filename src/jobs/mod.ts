// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネルから発行するバックグラウンドジョブ。
///
/// Discord にメッセージを送らずにエージェントループを回す (`src/ai/agent.ts` の共通実装)。
/// 出力は捨てずにジョブへ記録し、管理パネルから状態・ログ・結果を読めるようにする。
///
/// ジョブは 1 本ずつ順番に走らせる (同時に走るとモデルの枠と記憶の書き込みがぶつかる)。
/// 実行中のジョブは中断でき、`AbortSignal` でループを抜けてストリームを閉じる。

import fs from 'node:fs/promises';
import { config, get } from '../config.ts';
import { error, log, warn } from '../log.ts';
import { discord, fluxer } from '../clients.ts';
import { runAgent } from '../ai/agent.ts';
import { createChatSession } from '../ai/mod.ts';
import { buildSystemPrompt } from '../ai/prompt.ts';
import { isProviderName, type ProviderName } from '../ai/types.ts';
import { describeMessage } from '../ai/embeds.ts';

export type JobType = 'agent' | 'index' | 'dream';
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

/** 保持するジョブの数 (古いものから消える) */
const MAX_JOBS = 100;
/** 1 ジョブが持つイベントの数 (これ以上は捨てる) */
const MAX_EVENTS = 300;
/** 結果として残す本文の長さ */
const MAX_RESULT_CHARS = 20_000;
/** 既定で読む件数 (index) */
const DEFAULT_INDEX_LIMIT = 100;

const jobs: Job[] = [];
let counter = 0;
let running: { job: Job, controller: AbortController } | undefined;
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

const concurrency = (): number => {
  const n = Number(get(config, 'admin.jobConcurrency', 1));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
};

const runningCount = (): number => jobs.filter(j => j.status === 'running').length;

const event = (job: Job, kind: JobEvent['kind'], text: string): void => {
  if (job.events.length >= MAX_EVENTS) return;
  job.events.push({ at: Date.now(), kind, text: text.slice(0, 1_000) });
};

const asType = (value: unknown): JobType =>
  value === 'index' ? 'index' : value === 'dream' ? 'dream' : 'agent';

const asProvider = (value: unknown): ProviderName | undefined =>
  typeof value === 'string' && isProviderName(value) ? value : undefined;

const defaultProvider = (): ProviderName => {
  const v = get(config, 'ai.defaultProvider', process.env['AI_PROVIDER'] ?? 'rakutenai');
  return isProviderName(String(v)) ? v : 'rakutenai';
};

/** チャンネルを Discord / Fluxer のどちらから引くか */
const findChannel = async (channelId: string) => {
  for (const client of [discord, fluxer]) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (channel !== null) return channel;
    } catch { /* 見つからないのは想定内 */ }
  }
  return undefined;
};

/** チャンネルの直近のログを、aiHandler と同じ形の 1 行テキストにする */
const channelLog = async (channelId: string, limit: number): Promise<{ text: string, name: string, guildName?: string } | undefined> => {
  const channel = await findChannel(channelId);
  if (channel === undefined || !channel.isTextBased() || !('messages' in channel)) return undefined;
  const fetched = await channel.messages.fetch({ limit: Math.max(1, Math.min(limit, 200)) });
  const lines = [...fetched.values()]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map(m => `[${m.id}] ${new Date(m.createdTimestamp).toLocaleString('ja-JP')} | ${m.author.bot ? '[BOT] ' : ''}${m.author.username} (${m.author.id}): ${describeMessage(m)}`);
  const guild = 'guild' in channel ? channel.guild : undefined;
  return {
    text: lines.join('\n'),
    name: 'name' in channel ? String(channel.name) : channelId,
    ...(guild !== undefined ? { guildName: guild.name } : {}),
  };
};

const indexPrompt = (channelName: string, text: string): string =>
  `チャンネル #${channelName} の直近のログを読み、記憶に残すべき事実を memory ツールで保存してください。\n\n`
  + `- 人物の性格・立場・好み・関係、決まったこと、用語や由来、継続プロジェクトを、1 件 1 事実で保存する\n`
  + `- 粒度は3つ: サーバー全体の決定・共有事実は scope: "guild"。このチャンネル固有の話題・決まり・文脈は scope: "channel" (channelId は自動で入るので省略)。個人のプロフィールは scope: "user" + subject にその人物の名前/ID (話し相手以外の第3者も可。別名は tags)。\n`
  + `- user の既定 subject (background-job) に流されず、チャンネルの話題・出来事は guild か channel、人物プロフィールだけ user+subject に分ける。\n`
  + `- Notion のページ作成/更新・URL だけ・ボット自身の操作ログは保存しない。その奥にある耐久の事実 (決定・嗜好・関心・用語・人物像) を 1 件で書く\n`
  + `- 同じ出来事の日付違い・連作・言い換えを増やさない。変化や新情報は remember で追加せず、search で id を探して update で置換するか、古いものを forget してから入れる\n`
  + `- 1 事実は短く現在形で。長すぎると 300 字で切られる。日付は更新時刻が別に付くので、経緯上必要なければ本文に二重に書かない\n`
  + `- 保存したら、何を保存したかを短く箇条書きで返す (保存しなかったものは書かない)\n`
  + `- 挨拶・相槌・その場限りの雑談・推測・機微情報は保存しない\n\n`
  + `## ログ (#${channelName})\n${text}`;

/** dream 巡回の控えめな上限 */
const DREAM_MAX_CHANNELS = 12;
const DREAM_PER_CHANNEL_LIMIT = 25;
const DREAM_MAX_CHARS = 60_000;

/**
 * guild のテキスト系チャンネルを Discord 優先で列挙する。
 * Fluxer の同期チャンネルは Discord ID で扱う方針 (docs/ai.md)。
 * discord.js の union/互換差で型が煩雑になるので、実行時に必要な最小プロパティだけ unknown 経由で見る。
 */
const listGuildTextChannels = async (guildId: string): Promise<Array<{ id: string; name: string }>> => {
  for (const client of [discord, fluxer]) {
    try {
      const guild = await client.guilds.fetch(guildId);
      if (guild === null || guild === undefined) continue;
      const fetched = await guild.channels.fetch();
      const out: Array<{ id: string; name: string }> = [];
      for (const value of fetched.values()) {
        const ch = value as unknown as {
          id?: string;
          name?: string;
          isThread?: () => boolean;
          isTextBased?: () => boolean;
          messages?: unknown;
        } | null;
        if (ch === null || ch === undefined || typeof ch.id !== 'string') continue;
        // スレッド・VC・カテゴリは除外。メッセージを取得できる top-level テキスト系だけ。
        if (ch.isThread?.() === true) continue;
        if (typeof ch.messages === 'undefined') continue;
        if (ch.isTextBased?.() === false) continue;
        out.push({ id: ch.id, name: typeof ch.name === 'string' ? ch.name : ch.id });
        if (out.length >= DREAM_MAX_CHANNELS) break;
      }
      if (out.length > 0) return out;
    } catch {
      // この client に guild が無い / fetch できないのは想定内。次の client を試す。
    }
  }
  return [];
};

/** guild 全体の直近ログを巡回して集め、dream 用の1入力と guild 名を返す。 */
const collectDreamLog = async (guildId: string, perLimit: number): Promise<{ sections: string; guildName: string }> => {
  const channels = await listGuildTextChannels(guildId);
  if (channels.length === 0) throw new Error(`guild ${guildId} の巡回対象チャンネルがありません`);
  const sections: string[] = [];
  let guildName = guildId;
  let total = 0;
  for (const ch of channels) {
    const log = await channelLog(ch.id, perLimit);
    if (log === undefined || log.text.trim() === '') continue;
    guildName = log.guildName ?? guildName;
    const piece = `## #${log.name} (${ch.id})\n${log.text}`;
    if (total + piece.length > DREAM_MAX_CHARS) break;
    sections.push(piece);
    total += piece.length;
  }
  const sectionsText = sections.join('\n\n');
  if (sectionsText.trim() === '') throw new Error('dream: 巡回したチャンネルに読めるログがありません');
  return { sections: sectionsText, guildName };
};

/** 1 日のサーバー全体の出来事を巡回・統合する dream ジョブの指示。 */
const dreamPrompt = (guildName: string, sections: string): string =>
  `あなたはこのサーバー (${guildName}) のバックグラウンド記憶係です。Discord には返信せず、memory ツールだけを使います。\n`
  + `以下は直近に各チャンネルで起きた出来事のログです。1 日の振り返りとして、サーバー全体・チャンネル・登場人物の記憶を継続的に整理・更新してください。\n\n`
  + `- サーバー全体の決定・共有事実は scope: "guild"。チャンネル固有の話題・文脈は scope: "channel" (ログ見出しの channelId が分かる場合。不明なら guild か tags にチャンネル名)。個人のプロフィールは scope: "user" + subject に名前/ID (第3者可・別名 tags)。\n`
  + `- 出来事は episode 的なまとまりでも、memory には 1 事実 1 行の索引にする。長い経緯・引用・人物ページは Notion に書き、memory には索引と根拠メッセージ URL だけ残す。\n`
  + `- ボット自身の操作ログ・Notion 更新ミラー・URL だけのメモ・挨拶・相槌・推測・機微情報は保存しない。その奥にある耐久の事実 (決定・嗜好・関係・用語・人物像・継続プロジェクト) を選ぶ。\n`
  + `- 重複・言い換え・日付違いの連作を増やさない。search で既存 id を探し、update で置換、古いものは forget。削除より更新・統合・別名/出典の追加を優先し、許可なく記録を消さない。\n`
  + `- 保存・更新したものを短く箇条書きで返す。何も無ければその旨だけ。\n\n`
  + sections;

interface JobOutcome {
  text: string;
  usage?: { inputTokens: number, outputTokens: number, cachedInputTokens?: number };
  tools?: Record<string, number>;
  aborted?: boolean;
  error?: string;
}

/** 1 ジョブを実行する。Discord には何も送らない */
const execute = async (job: Job, signal: AbortSignal): Promise<JobOutcome> => {
  // index/dream は memory ツール (openai 互換) が必須。rakutenai 既定でも空回りさせない。
  const provider: ProviderName = (job.type === 'index' || job.type === 'dream')
    ? 'openai'
    : (job.provider ?? defaultProvider());

  // index は対象チャンネルのログを読んでから回す。agent は指示文だけでもよい。
  // dream は guild 全体を巡回するので単一 channelId は無く、guildId と job.limit を巡回件数に使う。
  let channel: { text: string, name: string, guildName?: string } | undefined;
  let dreamSections = '';
  let dreamGuildName = job.guildId ?? '';

  if (job.type === 'dream') {
    if (job.guildId === undefined || job.guildId === '') throw new Error('dream には guildId が必要です');
    const collected = await collectDreamLog(job.guildId, job.limit ?? DREAM_PER_CHANNEL_LIMIT);
    dreamSections = collected.sections;
    dreamGuildName = collected.guildName;
  } else if (job.channelId !== undefined && job.channelId !== '') {
    channel = await channelLog(job.channelId, job.limit ?? DEFAULT_INDEX_LIMIT);
    if (channel === undefined && job.type === 'index') throw new Error(`チャンネル ${job.channelId} を読めません`);
  }

  const input = job.type === 'dream'
    ? dreamPrompt(dreamGuildName, dreamSections)
    : job.type === 'index'
      ? indexPrompt(channel?.name ?? job.channelId ?? '', channel?.text ?? '')
      : [job.prompt ?? '', channel !== undefined ? `\n\n## チャンネル #${channel.name} の直近のログ\n${channel.text}` : ''].join('');

  if (input.trim() === '') throw new Error('prompt か channelId を指定してください');

  const chat = await createChatSession(provider, {
    ...(channel?.guildName !== undefined ? { guildName: channel.guildName } : {}),
    ...(channel !== undefined ? { channelName: channel.name } : {}),
  });
  const systemPrompt = await buildSystemPrompt(undefined, provider);
  chat.setSystemPrompt?.(systemPrompt);
  // RakutenAI はシステムプロンプトを入力の先頭に連結する
  const prefix = chat.setSystemPrompt == null ? systemPrompt : '';

  event(job, 'log', `${provider} / ${chat.label} で開始`);
  // ジョブには Discord の msg/author/url が無い。memory ツールが guild を解決できるよう、
  // ジョブの guildId だけを含む最小 meta を渡す (runAgent の meta は unknown 経由でツールへ渡る)。
  const jobMeta = {
    msg: {
      ...(job.guildId !== undefined && job.guildId !== '' ? { guild: { id: job.guildId } } : {}),
      ...(job.channelId !== undefined && job.channelId !== '' ? { channel: { id: job.channelId } } : {}),
      author: { id: 'background-job' },
    },
  };
  const result = await runAgent(chat, [{ type: 'text', text: prefix + input }], jobMeta, {
    signal,
    onEvent: (e) => {
      if (e.type === 'tool-call-detail') event(job, 'tool', `${e.data.name}${e.data.description !== '' ? ` (${e.data.description})` : ''}`);
      else if (e.type === 'error') event(job, 'error', `${e.code}: ${e.message}`);
    },
  });

  return {
    text: result.text.slice(0, MAX_RESULT_CHARS),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.tools.size > 0 ? { tools: Object.fromEntries(result.tools) } : {}),
    ...(result.aborted ? { aborted: true } : {}),
    ...(result.error !== undefined ? { error: result.error.message } : {}),
  };
};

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
    running = { job, controller };
    log(`job ${job.id}: start (${job.type}${job.channelId !== undefined ? `, channel ${job.channelId}` : ''})`);

    void (async () => {
      let outcome: JobOutcome;
      try {
        outcome = await execute(job, controller.signal);
      } catch (e) {
        outcome = { text: '', error: e instanceof Error ? e.message : String(e) };
      }
      finish(job, outcome);
      if (running?.job === job) running = undefined;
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

// ---------------------------------------------------------------------------
// 定期スケジュール (Dream 巡回などを間隔で自動 enqueue する)
//
// ジョブ自体はキューに積むだけ。ここでは「いつ enqueueJob するか」と設定の永続化だけを持つ。
// タイマーは startScheduler() 明示呼び出しまで開始しない (jobs 単体テスト・CLI import で
// 勝手に client 巡回や process 残存しないように)。unref で HTTP サーバ終了を妨げない。
// ---------------------------------------------------------------------------

export interface ScheduledJob {
  id: string;
  /** 投入するジョブ要求 (type: 'dream' | 'index' | 'agent') */
  request: JobRequest;
  intervalMs: number;
  enabled: boolean;
  createdAt: number;
  nextRunAt: number;
  lastRunAt?: number;
  runCount: number;
}

export interface ScheduleInput {
  request: JobRequest;
  intervalMs: number;
  enabled?: boolean;
  /** 初回だけ interval を待たずに遅らせる/早める場合の上書き (ms) */
  startDelayMs?: number;
}

const SCHEDULE_DIR = './data/jobs';
const SCHEDULE_PATH = `${SCHEDULE_DIR}/schedules.json`;
const SCHEDULE_TICK_MS = 60_000;
/** dream 巡回は全チャンネルのログを読む重いジョブ。短い間隔の誤登録を防ぐ下限 */
const MIN_SCHEDULE_INTERVAL_MS = 60 * 60 * 1000;
/** 初回 seed する dream の既定間隔 (1日) */
const DREAM_DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;

const schedules = new Map<string, ScheduledJob>();
let scheduleSeq = 0;
let schedulerStarted = false;
/** 永続ファイルが存在しなかった場合だけ初回 seed を許可する (壊れた既存ファイルは seed しない) */
let scheduleFileExisted = true;

const isScheduledJob = (value: unknown): value is ScheduledJob => {
  if (value === null || typeof value !== 'object') return false;
  const s = value as Partial<ScheduledJob>;
  return typeof s.id === 'string'
    && typeof s.intervalMs === 'number'
    && typeof s.nextRunAt === 'number'
    && typeof s.request === 'object'
    && s.request !== null;
};

const persistSchedules = async (): Promise<void> => {
  try {
    await fs.mkdir(SCHEDULE_DIR, { recursive: true });
    const body = JSON.stringify([...schedules.values()], null, 2);
    // 途中で落ちても壊れないよう、書いてから置き換える (memory/store と同じ)
    await fs.writeFile(`${SCHEDULE_PATH}.tmp`, body);
    await fs.rename(`${SCHEDULE_PATH}.tmp`, SCHEDULE_PATH);
  } catch (e) {
    error('scheduler persist failed:', e);
  }
};

const loadSchedules = async (): Promise<void> => {
  try {
    const raw = await fs.readFile(SCHEDULE_PATH, 'utf8');
    const arr = JSON.parse(raw) as unknown;
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (!isScheduledJob(item)) continue;
        const request: JobRequest = { ...item.request, type: asType(item.request.type) };
        schedules.set(item.id, { ...item, request });
      }
    }
  } catch (e) {
    const code = (e as { code?: string } | null)?.code;
    if (code === 'ENOENT') {
      scheduleFileExisted = false;
    } else {
      error('scheduler load failed, starting empty:', e);
    }
  }
};

const fireSchedule = (s: ScheduledJob, now: number): void => {
  enqueueJob(s.request);
  s.lastRunAt = now;
  s.runCount += 1;
  s.nextRunAt = now + s.intervalMs;
  void persistSchedules();
};

const tickSchedules = (): void => {
  const now = Date.now();
  for (const s of schedules.values()) {
    if (!s.enabled || s.nextRunAt > now) continue;
    try {
      fireSchedule(s, now);
      log(`scheduler: enqueued ${s.request.type} (${s.id})`);
    } catch (e) {
      // 壊れた schedule で毎 tick 再試行し続けないよう次回へ先送りし、設定は残す
      error(`scheduler fire failed for ${s.id}:`, e);
      s.nextRunAt = now + s.intervalMs;
      void persistSchedules();
    }
  }
};

export const listSchedules = (): ScheduledJob[] =>
  [...schedules.values()].sort((a, b) => a.nextRunAt - b.nextRunAt);

export const addSchedule = (input: ScheduleInput): ScheduledJob => {
  const intervalMs = Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.floor(Number(input.intervalMs) || 0));
  const now = Date.now();
  const id = `sch-${now.toString(36)}-${++scheduleSeq}`;
  const request: JobRequest = { ...input.request, type: asType(input.request.type) };
  const job: ScheduledJob = {
    id,
    request,
    intervalMs,
    enabled: input.enabled !== false,
    createdAt: now,
    nextRunAt: now + (typeof input.startDelayMs === 'number' ? input.startDelayMs : intervalMs),
    runCount: 0,
  };
  schedules.set(id, job);
  void persistSchedules();
  return job;
};

export const removeSchedule = (id: string): boolean => {
  const ok = schedules.delete(id);
  if (ok) void persistSchedules();
  return ok;
};

export const setScheduleEnabled = (id: string, enabled: boolean): ScheduledJob | undefined => {
  const s = schedules.get(id);
  if (s === undefined) return undefined;
  s.enabled = enabled;
  const now = Date.now();
  // 再有効化で過去分を連発しない。次回を now + interval に引き直す
  if (enabled && s.nextRunAt <= now) s.nextRunAt = now + s.intervalMs;
  void persistSchedules();
  return s;
};

/** 次回を待たずに今すぐ1回 enqueue する。無効な schedule は実行しない。 */
export const runScheduleNow = (id: string): Job | undefined => {
  const s = schedules.get(id);
  if (s === undefined || !s.enabled) return undefined;
  fireSchedule(s, Date.now());
  return jobs.find(j => j.type === s.request.type && j.guildId === s.request.guildId);
};

/**
 * 管理パネル (setupAdmin) の起動時に1回だけ呼ぶ。jobs 単体テストや CLI import では呼ばれない。
 * 初回かつ discord.guildId が設定されている場合だけ、dream の1日巡回を自動 seed する。
 */
export const startScheduler = (): void => {
  if (schedulerStarted) return;
  schedulerStarted = true;
  void (async () => {
    await loadSchedules();
    if (!scheduleFileExisted && schedules.size === 0) {
      const guildId = get(config, 'discord.guildId', process.env['DISCORD_GUILD_ID'] ?? '');
      if (typeof guildId === 'string' && guildId !== '') {
        const now = Date.now();
        const id = `sch-dream-${++scheduleSeq}`;
        const request: JobRequest = { type: 'dream', guildId, provider: 'openai' };
        const job: ScheduledJob = {
          id,
          request,
          intervalMs: DREAM_DEFAULT_INTERVAL_MS,
          enabled: true,
          createdAt: now,
          nextRunAt: now + DREAM_DEFAULT_INTERVAL_MS,
          runCount: 0,
        };
        schedules.set(id, job);
        void persistSchedules();
        log(`scheduler: seeded daily dream for guild ${guildId}`);
      }
    }
    const timer = setInterval(() => {
      try { tickSchedules(); } catch (e) { error('scheduler tick error:', e); }
    }, SCHEDULE_TICK_MS);
    // HTTP サーバ終了やテスト完了をタイマーで引き延ばさない (Node 以外では握りつぶす)
    (timer as { unref?: () => void }).unref?.();
    log(`job scheduler started (${schedules.size} schedule(s), tick ${SCHEDULE_TICK_MS}ms)`);
  })().catch(e => {
    error('scheduler start failed:', e);
    schedulerStarted = false;
  });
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
  if (job.status === 'running' && running?.job === job) {
    event(job, 'log', '中断しました');
    running.controller.abort();
    return true;
  }
  return false;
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
