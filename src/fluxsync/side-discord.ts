// SPDX-License-Identifier: AGPL-3.0-or-later

/// Discord 側への出し方: discord.js の WebhookClient で投稿・編集・削除する。

import { WebhookClient, type Snowflake } from 'discord.js';
import { discord } from '../clients.ts';
import { convertEmojis, guildOfChannel, stickerLinks, type Outgoing, type Side } from './sides.ts';
import { whMapDiscord, type WebhookLink } from './state.ts';

/** Discord の本文の上限 */
const DISCORD_CONTENT_CHARS = 2000;


/** Each WebhookClient owns its own REST rate limit buckets. */
const discordWebhooks = new Map<Snowflake, WebhookClient>();

const discordWebhook = (via: WebhookLink): WebhookClient => {
  let wh = discordWebhooks.get(via.whID);
  if (wh === undefined) {
    wh = new WebhookClient({ id: via.whID, token: via.whToken });
    discordWebhooks.set(via.whID, wh);
  }
  return wh;
};

/** Discord に出す本文。Discord の webhook は返信できないので、返信先のリンクを先頭に付ける */
const contentForDiscord = ({ m, channelId, replyTo }: Outgoing): string => {
  const guild = guildOfChannel(discord, channelId);
  const replyLine = replyTo === undefined || guild === undefined ? ''
    : `-# ↩ https://discord.com/channels/${guild.id}/${channelId}/${replyTo}\n`;
  return (replyLine + convertEmojis(m.content ?? '', guild) + stickerLinks(m.stickers)).slice(0, DISCORD_CONTENT_CHARS);
};

export const discordSide: Side = {
  name: 'discord',
  label: 'Discord',
  client: discord,
  links: whMapDiscord,
  peerIds: new Map(),

  post: async (out, sender) => {
    const { m } = out;
    const sent = await discordWebhook(out.via).send({
      allowedMentions: {
        parse: [], // とりあえずメンション無し
      },
      username: sender.username,
      avatarURL: sender.avatarURL,
      content: contentForDiscord(out),
      embeds: m.embeds,
      files: [...m.attachments.values()],
      tts: m.tts,
      withComponents: false,
    });
    return sent.id;
  },

  edit: async (out, id) => {
    await discordWebhook(out.via).editMessage(id, {
      content: contentForDiscord(out),
      embeds: out.m.embeds,
      allowedMentions: { parse: [] },
    });
  },

  remove: async (via, id) => {
    await discordWebhook(via).deleteMessage(id);
  },

  isGone: e => {
    const { code, status } = e as { code?: number, status?: number };
    return code === 10008 || status === 404;
  },
};
