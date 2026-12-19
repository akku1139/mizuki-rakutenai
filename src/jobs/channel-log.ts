// SPDX-License-Identifier: AGPL-3.0-or-later

/// ジョブに読ませる、チャンネルの直近のログ。

import { describeMessage } from '../ai/embeds.ts';
import { discord, fluxer } from '../clients.ts';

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

export interface ChannelLog {
  text: string,
  name: string,
  guildId?: string,
  guildName?: string,
}

/** チャンネルの直近のログを、Discord での応答と同じ形の 1 行テキストにする */
export const channelLog = async (channelId: string, limit: number): Promise<ChannelLog | undefined> => {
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
    ...(guild !== undefined ? { guildId: guild.id, guildName: guild.name } : {}),
  };
};
