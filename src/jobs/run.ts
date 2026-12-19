// SPDX-License-Identifier: AGPL-3.0-or-later

/// ジョブ 1 本の実行。Discord には何も送らず、エージェントループ (`src/ai/agent.ts`) を回す。
///
/// ジョブには話しかけてきたメッセージが無いので、メッセージを前提にするツール
/// (履歴の取得や検索) は使えない。記憶は、対象のサーバーが分かれば使える。

import { runAgent } from '../ai/agent.ts';
import { defaultProvider, openChat } from '../ai/providers.ts';
import { channelLog, type ChannelLog } from './channel-log.ts';
import { event, type Job, type JobOutcome } from './types.ts';

/** 結果として残す本文の長さ */
const MAX_RESULT_CHARS = 20_000;
/** 既定で読む件数 (index) */
const DEFAULT_INDEX_LIMIT = 100;


const indexPrompt = (channelName: string, text: string): string =>
  `チャンネル #${channelName} の直近のログを読み、記憶に残すべき事実を memory ツールで保存してください。\n\n`
  + `- 人物の性格・立場・好み・関係、決まったこと、用語や由来を、1 件 1 事実で保存する\n`
  + `- 保存したら、何を保存したかを短く箇条書きで返す (保存しなかったものは書かない)\n`
  + `- 挨拶・相槌・その場限りの雑談・推測・機微情報は保存しない\n\n`
  + `## ログ (#${channelName})\n${text}`;

/** 1 ジョブを実行する。Discord には何も送らない */
export const runJob = async (job: Job, signal: AbortSignal): Promise<JobOutcome> => {
  const provider = job.provider ?? defaultProvider();

  // index は対象チャンネルのログを読んでから回す。agent は指示文だけでもよい
  let channel: ChannelLog | undefined;
  if (job.channelId !== undefined && job.channelId !== '') {
    channel = await channelLog(job.channelId, job.limit ?? DEFAULT_INDEX_LIMIT);
    if (channel === undefined && job.type === 'index') throw new Error(`チャンネル ${job.channelId} を読めません`);
  }

  const input = job.type === 'index'
    ? indexPrompt(channel?.name ?? job.channelId ?? '', channel?.text ?? '')
    : [job.prompt ?? '', channel !== undefined ? `\n\n## チャンネル #${channel.name} の直近のログ\n${channel.text}` : ''].join('');

  if (input.trim() === '') throw new Error('prompt か channelId を指定してください');

  // RakutenAI はシステムプロンプトを入力の先頭に連結する
  const { chat, preamble: prefix } = await openChat(provider, {
    ...(channel?.guildName !== undefined ? { guildName: channel.guildName } : {}),
    ...(channel !== undefined ? { channelName: channel.name } : {}),
  });

  event(job, 'log', `${provider} / ${chat.label} で開始`);
  // 記憶はサーバー単位。指定されたサーバーか、対象チャンネルのサーバーに書く
  const guildId = job.guildId ?? channel?.guildId;
  const result = await runAgent(chat, [{ type: 'text', text: prefix + input }], guildId !== undefined ? { guildId } : {}, {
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
