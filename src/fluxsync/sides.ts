// SPDX-License-Identifier: AGPL-3.0-or-later

/// 同期の「片側」(Discord / Fluxer)。
///
/// 転送の流れ (mod.ts) は両方向で同じで、違うのは「相手側の投稿を、この側にどう出すか」だけ。
/// その違いを `Side` に閉じ込める。Discord は discord.js の WebhookClient、Fluxer は
/// webhook の HTTP API を直接叩く (添付ファイルを multipart で送るため)。

import {
  WebhookClient,
  type Client,
  type Guild,
  type Message,
  type OmitPartialGroupDMChannel,
  type PartialMessage,
  type Snowflake,
} from 'discord.js';
import { discord, fluxer } from '../clients.ts';
import { settings } from '../config.ts';
import { whMapDiscord, whMapFluxer, type WebhookLink } from './state.ts';

export type Incoming = OmitPartialGroupDMChannel<Message>;
export type Edited = OmitPartialGroupDMChannel<Message | PartialMessage>;

/** Discord の本文の上限 */
const DISCORD_CONTENT_CHARS = 2000;

/** 相手側から来て、この側に出す投稿 */
export interface Outgoing<M extends Edited = Edited> {
  /** 元の投稿 (相手側) */
  m: M,
  /** 出す先のチャンネル */
  channelId: Snowflake,
  /** 出す先のチャンネルの webhook */
  via: WebhookLink,
  /** 返信先の、この側での ID (返信でないか、対応が分からなければ undefined) */
  replyTo: Snowflake | undefined,
}

/** 転送した投稿に付ける、元の投稿者の名前とアイコン */
export interface Sender {
  username: string,
  avatarURL: string | undefined,
}

export interface Side {
  /** ログに出す名前 */
  name: 'discord' | 'fluxer',
  /** 相手側に転送したときに、投稿者名の後ろに付ける名前 */
  label: string,
  client: Client,
  /** この側のチャンネル → その webhook と、同期先 (相手側) のチャンネル */
  links: Record<string, WebhookLink>,
  /**
   * この側のメッセージ ID → 相手側のメッセージ ID (元の投稿と転送した投稿を、両方向に引く)。
   * Lost on restart, and reactions only fire while discord.js still caches the message.
   */
  peerIds: Map<Snowflake, Snowflake>,
  /** 投稿する。出した投稿の ID を返す */
  post(out: Outgoing<Incoming>, sender: Sender): Promise<Snowflake>,
  /** 出してある投稿を書き換える */
  edit(out: Outgoing, id: Snowflake): Promise<void>,
  /** 出してある投稿を消す */
  remove(via: WebhookLink, id: Snowflake): Promise<void>,
  /** `edit` の失敗が「その投稿はもう無い」だったか */
  isGone(e: unknown): boolean,
}

const guildOfChannel = (c: Client, channelId: Snowflake): Guild | undefined => {
  const ch = c.channels.cache.get(channelId);
  return ch !== undefined && 'guild' in ch ? ch.guild : undefined;
};

const convertEmojis = (content: string, target: Guild | undefined): string =>
  target === undefined ? content : content.replace(/<a?:([^:\s]+):\d+>/g, (_full, name: string) =>
    target.emojis.cache.find(e => e.name === name)?.toString() ?? `:${name}:`);

/** Sticker IDs are server local, and Discord webhooks cannot send stickers at all. */
const stickerLinks = (stickers: Message['stickers'] | undefined): string =>
  [...(stickers?.values() ?? [])].map(s => `\n${s.url}`).join('');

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

/** Fluxer の webhook が返したエラー。本文は JSON とは限らない (プロキシの 502 など) */
class FluxerWebhookError extends Error {
  readonly status: number;

  constructor(what: string, status: number, body: string) {
    super(`fluxer webhook ${what} error: ${status} ${body}`);
    this.status = status;
  }
}

/** Fluxer の webhook を直接叩く。失敗の応答は例外にする */
const fluxerWebhook = async (what: string, via: WebhookLink, path: string, init: RequestInit): Promise<Response> => {
  const res = await fetch(`${settings.fluxer.apiBase()}/webhooks/${via.whID}/${via.whToken}${path}`, init);
  if (!res.ok) throw new FluxerWebhookError(what, res.status, await res.text());
  return res;
};

/** Fluxer に出す本文 */
const contentForFluxer = ({ m, channelId }: Outgoing): string =>
  convertEmojis(m.content ?? '', guildOfChannel(fluxer, channelId)) + stickerLinks(m.stickers);

export const fluxerSide: Side = {
  name: 'fluxer',
  label: 'Fluxer',
  client: fluxer,
  links: whMapFluxer,
  peerIds: new Map(),

  post: async (out, sender) => {
    const { m } = out;
    const formData = new FormData();
    formData.append('payload_json', JSON.stringify({
      allowed_mentions: {
        parse: [], // とりあえずメンション無し
      },
      message_reference: out.replyTo === undefined ? undefined : { message_id: out.replyTo },
      username: sender.username,
      avatar_url: sender.avatarURL,
      content: contentForFluxer(out),
      embeds: m.embeds,
      attachments: Array.from(m.attachments.values()).map((a, i) => ({
        id: i,
        filename: a.name,
        content_type: a.contentType,
        description: a.description ?? undefined,
        /** MessageAttachmentFlags: IS_SPOILER (8), CONTAINS_EXPLICIT_MEDIA (16), IS_ANIMATED (32) */
        flags: 8 * Number(a.spoiler),
        // duration:
        // waveform:
      })),
      // https://github.com/fluxerjs/core/blob/cca2f8ff28f82e8a4d43c834ed38f08d484a8bd6/packages/fluxer-core/src/structures/Webhook.ts#L28-L35
      // https://github.com/KartoffelChipss/bifrost/blob/923a2161ffe0795f90e78e66e6daedc8c6992046/src/services/WebhookService.ts#L240-L246
      // https://github.com/fluxerapp/fluxer/blob/29f0f34c76414adb40fcd8dfd040f6b7f4da2b41/fluxer_api/src/api/webhook/tests/WebhookMultipartAttachmentUploads.test.ts
      // https://deepwiki.com/search/webhook_0ce957d0-db57-4f93-8e53-4b8471941adf?mode=deep
      tts: m.tts,
      withComponents: false,
    }));

    const files = await Promise.all(m.attachments.map(async a => ({ name: a.name, data: await (await fetch(a.proxyURL)).blob() })));
    files.forEach((f, i) => formData.append(`files[${i}]`, f.data, f.name));

    const res = await fluxerWebhook('send', out.via, '?wait=true', { method: 'POST', body: formData });
    return (await res.json() as { id: Snowflake }).id;
  },

  edit: async (out, id) => {
    await fluxerWebhook('edit', out.via, `/messages/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: contentForFluxer(out),
        embeds: out.m.embeds,
        allowed_mentions: { parse: [] },
      }),
    });
  },

  remove: async (via, id) => {
    await fluxerWebhook('delete', via, `/messages/${id}`, { method: 'DELETE' });
  },

  isGone: e => e instanceof FluxerWebhookError && e.status === 404,
};
