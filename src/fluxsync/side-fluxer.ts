// SPDX-License-Identifier: AGPL-3.0-or-later

/// Fluxer 側への出し方: webhook の HTTP API を直接叩く (添付ファイルを multipart で送るため、
/// discord.js を通さない)。

import type { Snowflake } from 'discord.js';
import { fluxer } from '../clients.ts';
import { settings } from '../config.ts';
import { convertEmojis, guildOfChannel, stickerLinks, type Outgoing, type Side } from './sides.ts';
import { whMapFluxer, type WebhookLink } from './state.ts';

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
