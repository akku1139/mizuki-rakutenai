// SPDX-License-Identifier: AGPL-3.0-or-later

/// fetch_message / fetch_messages_history: メッセージを URL や位置で読むツール。

import type { Client, Message } from 'discord.js';
import {
  accessError, channelsOf, clientForUrl, fetchFailure, messageForModel, parseMessageUrl, resolveChannel,
  type ChannelLike, type GuildLike,
} from './discord.ts';
import { errText, hasMessage, NEEDS_MESSAGE, type AITool, type MessageContext } from './types.ts';

/// fetch_message: メッセージURLから1件取得

export const fetchMessage: AITool = {
  description: 'DiscordのメッセージURLからメッセージ内容を取得します',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'メッセージのURL' },
    },
    required: ['url'],
  },
  async execute({ url }, context) {
    if (!hasMessage(context)) return NEEDS_MESSAGE;
    try {
      const parsed = parseMessageUrl(String(url));
      if (!parsed?.messageId || !parsed.guildId) return [false, { error: 'URLのパース中にエラーが発生しました' }];
      const client = clientForUrl(String(url), context.msg.client as Client<boolean>);
      const channel = await client.channels.fetch(parsed.channelId);
      if (!channel?.isTextBased()) return [false, { error: 'チャンネルを取得できませんでした' }];
      const denied = accessError(channel as unknown as ChannelLike, context);
      if (denied !== undefined) return [false, denied];
      const message = await channel.messages.fetch(parsed.messageId) as Message<boolean>;
      return [true, messageForModel(message)];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};

/** ID だけの anchor がどのチャンネルのメッセージかを、サーバーのチャンネルとスレッドを順に当たって探す */
const findChannelOfMessage = async (guild: GuildLike, messageId: string): Promise<ChannelLike | undefined> => {
  const { channels, threads } = channelsOf(guild);
  for (const channel of [...channels.filter(c => c.isTextBased?.() === true), ...threads]) {
    try {
      if (await channel.messages.fetch(messageId)) return channel;
    } catch { /* このチャンネルには無い */ }
  }
  return undefined;
};

/** anchor が指すチャンネル。channel を指定していないときにだけ使う */
const channelOfAnchor = async ({ msg }: MessageContext, anchor: string, anchorId: string): Promise<ChannelLike | undefined> => {
  const parsed = parseMessageUrl(anchor);
  if (parsed?.channelId) {
    const fetched = await clientForUrl(anchor, msg.client as Client<boolean>).channels.fetch(parsed.channelId);
    return fetched?.isTextBased() ? fetched as unknown as ChannelLike : undefined;
  }
  if (msg.guild) return findChannelOfMessage(msg.guild as unknown as GuildLike, anchorId);
  return undefined;
};

/// fetch_messages_history: 特定メッセージ周辺の履歴を取得

export const fetchMessagesHistory: AITool = {
  description: 'Discordのチャンネル履歴を取得します。anchor 未指定ならチャンネルの最新メッセージを起点にします。'
    + 'channel は URL・<#id>・ID・#名前・名前 のどれでも指定できます (名前は曖昧一致)。'
    + 'channel 未指定で anchor が別チャンネルのメッセージを指す場合は、そのチャンネルを解決します。',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'チャンネルの指定。URL・<#id>・ID・#名前・名前 (曖昧一致) のどれでもよい。未指定なら anchor または現在のチャンネル' },
      anchor: { type: 'string', description: '起点メッセージのURLまたはID。未指定ならチャンネルの最新メッセージ' },
      direction: {
        type: 'string',
        enum: ['before', 'after', 'around'],
        description: '取得方向。before: 古い, after: 新しい, around: 周辺。既定 before',
      },
      limit: { type: 'number', description: '取得するメッセージ数 (1-100, 既定 30)' },
    },
  },
  async execute({ channel: channelArg, anchor, direction, limit }, context) {
    if (!hasMessage(context)) return NEEDS_MESSAGE;
    const { msg } = context;
    try {
      let channel = msg.channel as unknown as ChannelLike;
      const channelExplicit = channelArg !== undefined && channelArg !== '';
      if (channelExplicit) {
        const resolved = await resolveChannel(context, String(channelArg));
        if ('error' in resolved) return [false, resolved.error];
        channel = resolved.channel;
      }

      const dir = direction === 'after' || direction === 'around' ? direction : 'before';
      const count = typeof limit === 'number' ? Math.min(Math.max(Math.trunc(limit), 1), 100) : 30;

      let anchorId: string | undefined;
      if (anchor !== undefined && anchor !== '') {
        anchorId = parseMessageUrl(String(anchor))?.messageId ?? String(anchor);
        // channel 未指定時は anchor が存在するチャンネルを解決する
        if (!channelExplicit) channel = await channelOfAnchor(context, String(anchor), anchorId) ?? channel;
      } else {
        try {
          const latest = await channel.messages.fetch({ limit: 1 });
          anchorId = [...latest.values()][0]?.id;
        } catch (e) {
          return [false, fetchFailure(channel, e)];
        }
        if (!anchorId && msg.id) anchorId = msg.id;
      }

      const denied = accessError(channel, context);
      if (denied !== undefined) return [false, denied];

      let messages: Map<string, Message<boolean>>;
      try {
        messages = await channel.messages.fetch({ cache: false, limit: count, ...(anchorId ? { [dir]: anchorId } : {}) });
      } catch (e) {
        return [false, fetchFailure(channel, e)];
      }
      const items = [...messages.values()]
        .map(m => ({ id: m.id, ...messageForModel(m) }))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      return [true, {
        channel: { id: channel.id, name: channel.name },
        anchor: anchorId,
        direction: dir,
        count: items.length,
        messages: items,
      }];
    } catch (err) {
      return [false, errText(err)];
    }
  },
};
