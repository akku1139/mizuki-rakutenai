// SPDX-License-Identifier: AGPL-3.0-or-later
import { log, error } from '../log.ts';

/// Bridges channels between Discord and Fluxer via webhooks.

import {
  ChannelType,
  ThreadAutoArchiveDuration,
  WebhookClient,
  type Client,
  type Guild,
  type Message,
  type MessageReaction,
  type OmitPartialGroupDMChannel,
  type PartialMessageReaction,
  type PartialUser,
  type Snowflake,
  type TextChannel,
  type User as DiscordUser,
} from 'discord.js';
import { discord, fluxer } from '../clients.ts';
import { config, get } from '../config.ts';
import { hiResAvatar } from '../utils.ts';
import {
  getPairedThread,
  linkThreads,
  saveThreadPairs,
  saveWhMap,
  unlinkThread,
  whMapDiscord,
  whMapFluxer,
  type WebhookLink,
} from './state.ts';

// TODO:
// m.type === MessageType.UserJoin

/** Lost on restart, and reactions only fire while discord.js still caches the message. */
const dToF = new Map<Snowflake, Snowflake>();
const fToD = new Map<Snowflake, Snowflake>();

const linkMessages = (discordId: Snowflake, fluxerId: Snowflake) => {
  dToF.set(discordId, fluxerId);
  fToD.set(fluxerId, discordId);
  for (const m of [dToF, fToD]) {
    if (m.size <= 5000) continue;
    const oldest = m.keys().next();
    if (!oldest.done) m.delete(oldest.value);
  }
};

/** Each WebhookClient owns its own REST rate limit buckets. */
const discordWHs = new Map<Snowflake, WebhookClient>();

const getDiscordWH = (info: WebhookLink): WebhookClient => {
  let wh = discordWHs.get(info.whID);
  if (wh === undefined) {
    wh = new WebhookClient({ id: info.whID, token: info.whToken });
    discordWHs.set(info.whID, wh);
  }
  return wh;
};

const guildOfChannel = (c: Client, channelId: Snowflake): Guild | undefined => {
  const ch = c.channels.cache.get(channelId);
  return ch !== undefined && 'guild' in ch ? ch.guild : undefined;
};

const convertEmojis = (content: string, target: Guild | undefined): string =>
  target === undefined ? content : content.replace(/<a?:([^:\s]+):\d+>/g, (_full, name: string) =>
    target.emojis.cache.find(e => e.name === name)?.toString() ?? `:${name}:`);

/** Sticker IDs are server local, and Discord webhooks cannot send stickers at all. */
const stickerLinks = (stickers: Message['stickers']): string =>
  [...stickers.values()].map(s => `\n${s.url}`).join('');

/** ペアのスレッドを作ったときに置く最初の投稿。転送しないよう他と区別できる文面にしてある */
const THREAD_NOTICE = '-# ↔ スレッドを連携しました';

/** スレッドの中のメッセージなら、親チャンネルの同期設定を返す */
const linkFor = (whMap: Record<string, WebhookLink>, c: Client, channelId: Snowflake): WebhookLink | undefined => {
  const wh = whMap[channelId];
  if (wh !== undefined) return wh;
  const ch = c.channels.cache.get(channelId);
  return ch?.isThread() ? whMap[ch.parentId ?? ''] : undefined;
};

/** 同期先のチャンネルに対応するスレッドを作る。フォーラム系は最初の投稿が必須なので THREAD_NOTICE を入れる */
const createPairedThread = async (c: Client, channelId: Snowflake, name: string): Promise<Snowflake | undefined> => {
  const ch = await c.channels.fetch(channelId).catch(() => null);
  if (ch === null || !('threads' in ch)) return undefined;
  try {
    const t = ch.type === ChannelType.GuildForum || ch.type === ChannelType.GuildMedia
      ? await ch.threads.create({ name, message: { content: THREAD_NOTICE } })
      : await (ch as TextChannel).threads.create({ name, type: ChannelType.PublicThread, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
    return t.id;
  } catch (e) {
    error('failed to create a paired thread:', e);
    return undefined;
  }
};

/** ペアのスレッド ID を返す。無ければ作る。連投などで同時に来ても1つだけ作る */
const pendingThreads = new Map<Snowflake, Promise<Snowflake | undefined>>();
const pairedThread = (
  c: Client,
  side: 'discord' | 'fluxer',
  srcThread: { id: Snowflake, name: string },
  targetChannelId: Snowflake,
): Promise<Snowflake | undefined> => {
  const existing = getPairedThread(srcThread.id);
  if (existing !== undefined) return Promise.resolve(existing);
  let p = pendingThreads.get(srcThread.id);
  if (p === undefined) {
    p = createPairedThread(c, targetChannelId, srcThread.name)
      .then(async id => {
        if (id !== undefined) {
          if (side === 'discord') linkThreads(srcThread.id, id);
          else linkThreads(id, srcThread.id);
          await saveThreadPairs();
        }
        return id;
      })
      .finally(() => pendingThreads.delete(srcThread.id));
    pendingThreads.set(srcThread.id, p);
  }
  return p;
};

const onDiscordMessage = async (m: OmitPartialGroupDMChannel<Message>): Promise<void> => {
  const whInfo = linkFor(whMapDiscord, discord, m.channelId);
  if (!whInfo || m.author.id === whInfo.whID || m.content === THREAD_NOTICE) return;
  log('sending a message to fluxer:', m.id);
  const targetInfo = whMapFluxer[whInfo.targetChannelID];
  if (!targetInfo) return;
  const repliedId = dToF.get(m.reference?.messageId ?? '');

  // スレッド内のメッセージはペアのスレッドに流す。ペアが無ければ作る
  const threadId = m.channel.isThread()
    ? await pairedThread(fluxer, 'discord', m.channel, whInfo.targetChannelID)
    : undefined;

  const formData = new FormData();
  formData.append('payload_json', JSON.stringify({
    allowed_mentions: {
      parse: [], // とりあえずメンション無し
    },
    message_reference: repliedId === undefined ? undefined : { message_id: repliedId },
    username: `${m.member?.nickname ?? m.author.displayName}#Discord`,
    avatar_url: hiResAvatar(m.member?.avatarURL() ?? m.author.avatarURL()) ?? void 0,
    content: convertEmojis(m.content, guildOfChannel(fluxer, whInfo.targetChannelID)) + stickerLinks(m.stickers),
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

  (await Promise.all(m.attachments.map<Promise<[string, Blob]>>(async a => [a.name, await (await fetch(a.proxyURL)).blob()])))
    .forEach((f, i) => formData.append(`files[${i}]`, f[1], f[0]));

  const whUrl = `${get(config, 'fluxer.apiBase', 'https://api.fluxer.app')}/webhooks/${targetInfo.whID}/${targetInfo.whToken}?wait=true`;
  let res = await fetch(threadId === undefined ? whUrl : `${whUrl}&thread_id=${threadId}`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok && threadId !== undefined) {
    // ペア先のスレッドが消えていたら対応を外す。どちらにせよチャンネル直下に流し直す
    if (res.status === 404) {
      unlinkThread(m.channelId);
      await saveThreadPairs();
    }
    res = await fetch(whUrl, { method: 'POST', body: formData });
  }
  if (!res.ok) {
    // Error bodies are not always JSON, e.g. a proxy 502.
    error('fluxer webhook error:', res.status, await res.text());
    return;
  }
  linkMessages(m.id, (await res.json() as { id: Snowflake }).id);
};

const onFluxerMessage = async (m: OmitPartialGroupDMChannel<Message>): Promise<void> => {
  const whInfo = linkFor(whMapFluxer, fluxer, m.channelId);
  if (!whInfo || m.author.id === whInfo.whID || m.content === THREAD_NOTICE) {
    if (m.author.id === get(config, 'fluxsync.setupAllowedUserId', '1493964990916384451') && (m.content === '=syncsetup' || m.content.startsWith('=syncsetup '))) {
      const distCh = m.content.split(' ')[1] ?? '';
      // webhookを作る前に同期先を確かめ、失敗時に片側だけwebhookが残らないようにする
      const dist = /^\d+$/.test(distCh) ? await discord.channels.fetch(distCh).catch(() => null) : null;
      if (dist === null || !dist.isTextBased() || !('createWebhook' in dist)) {
        await m.reply('usage: `=syncsetup <Discord text channel ID>`');
        return;
      }
      const whSrc = await (m.channel as TextChannel).createWebhook({ name: 'Fluxer Sync' });
      const whDist = await (dist as TextChannel).createWebhook({ name: 'Fluxer Sync' });
      whMapFluxer[m.channelId] = { whID: whSrc.id, whToken: whSrc.token, targetChannelID: distCh };
      whMapDiscord[distCh] = { whID: whDist.id, whToken: whDist.token, targetChannelID: m.channelId };
      await saveWhMap();
      await m.reply(`link channel between https://discord.com/channels/${get(config, 'discord.guildId', '1255359848644608035')}/${distCh} and https://fluxer.app/channels/${get(config, 'fluxer.guildId', '1493971310876907609')}/${m.channelId}`);
    }
    return;
  }
  log('sending a message to discord:', m.id);
  const targetInfo = whMapDiscord[whInfo.targetChannelID];
  if (!targetInfo) return;
  const targetGuild = guildOfChannel(discord, whInfo.targetChannelID);
  const repliedId = fToD.get(m.reference?.messageId ?? '');

  // スレッド内のメッセージはペアのスレッドに流す。ペアが無ければ作る
  const threadId = m.channel.isThread()
    ? await pairedThread(discord, 'fluxer', m.channel, whInfo.targetChannelID)
    : undefined;

  // Discord webhooks cannot reply.
  const replyLine = repliedId === undefined || targetGuild === undefined ? ''
    : `-# ↩ https://discord.com/channels/${targetGuild.id}/${threadId ?? whInfo.targetChannelID}/${repliedId}\n`;
  const avatarUrl = hiResAvatar(m.member?.avatarURL() ?? m.author.avatarURL());
  const payload = {
    allowedMentions: {
      parse: [], // とりあえずメンション無し
    },
    username: `${m.member?.nickname ?? m.author.displayName}#Fluxer`,
    ...(avatarUrl ? { avatarURL: avatarUrl } : {}),
    content: (replyLine + convertEmojis(m.content, targetGuild) + stickerLinks(m.stickers)).slice(0, 2000),
    embeds: m.embeds,
    files: [...m.attachments.values()],
    tts: m.tts,
    withComponents: false,
  };
  let sent = threadId === undefined ? undefined
    : await getDiscordWH(targetInfo).send({ ...payload, threadId }).catch(async (e: { status?: number, code?: number }) => {
      // ペア先のスレッドが消えていたら対応を外す
      if (e?.status === 404 || e?.code === 10003) {
        unlinkThread(m.channelId);
        await saveThreadPairs();
      }
      return undefined;
    });
  // スレッドへの投稿に失敗したらチャンネル直下に流し直す
  sent ??= await getDiscordWH(targetInfo).send(payload);
  linkMessages(sent.id, m.id);
};

const bridgeReactions = (from: Client, to: Client, idMap: Map<Snowflake, Snowflake>, whMap: Record<string, WebhookLink>): void => {
  const handle = async (r: MessageReaction | PartialMessageReaction, u: DiscordUser | PartialUser, remove: boolean) => {
    // Our own mirrored reaction is in the count too.
    if (u.bot || (remove && (r.count ?? 0) - (r.me ? 1 : 0) > 0)) return;
    const targetId = idMap.get(r.message.id);
    const wh = linkFor(whMap, from, r.message.channelId);
    if (targetId === undefined || !wh) return;
    const ch = await to.channels.fetch(getPairedThread(r.message.channelId) ?? wh.targetChannelID);
    if (!ch?.isTextBased()) return;
    const msg = await ch.messages.fetch(targetId);
    const emoji = r.emoji.id === null ? r.emoji.name : msg.guild?.emojis.cache.find(e => e.name === r.emoji.name);
    if (!emoji) return;
    if (remove) await msg.reactions.cache.get(typeof emoji === 'string' ? emoji : emoji.id)?.users.remove();
    else await msg.react(emoji);
  };
  from.on('messageReactionAdd', (r, u) => void handle(r, u, false));
  from.on('messageReactionRemove', (r, u) => void handle(r, u, true));
};

const onDiscordMessageUpdate = async (_oldMsg: any, newMsg: any): Promise<void> => {
  const m = newMsg.partial ? await newMsg.fetch().catch(() => newMsg) : newMsg;
  const fluxerId = dToF.get(m.id);
  if (!fluxerId) return;
  const whInfo = linkFor(whMapDiscord, discord, m.channelId);
  if (!whInfo) return;
  const targetInfo = whMapFluxer[whInfo.targetChannelID];
  if (!targetInfo) return;
  const threadQuery = getPairedThread(m.channelId);
  try {
    const res = await fetch(`${get(config, 'fluxer.apiBase', 'https://api.fluxer.app')}/webhooks/${targetInfo.whID}/${targetInfo.whToken}/messages/${fluxerId}${threadQuery === undefined ? '' : `?thread_id=${threadQuery}`}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: (m.content ?? '') + stickerLinks(m.stickers),
        embeds: m.embeds,
        allowed_mentions: { parse: [] },
      }),
    });
    if (!res.ok) {
      if (res.status === 404) {
        dToF.delete(m.id);
        fToD.delete(fluxerId);
      }
      error('fluxer webhook edit error:', res.status, await res.text());
    }
  } catch (e) {
    error('failed to edit fluxer webhook message:', e);
  }
};

const onDiscordMessageDelete = async (m: Message | { id: Snowflake, channelId: Snowflake }): Promise<void> => {
  const fluxerId = dToF.get(m.id);
  if (!fluxerId) return;
  const whInfo = linkFor(whMapDiscord, discord, m.channelId);
  if (!whInfo) return;
  const targetInfo = whMapFluxer[whInfo.targetChannelID];
  if (!targetInfo) return;
  const threadQuery = getPairedThread(m.channelId);
  try {
    const res = await fetch(`${get(config, 'fluxer.apiBase', 'https://api.fluxer.app')}/webhooks/${targetInfo.whID}/${targetInfo.whToken}/messages/${fluxerId}${threadQuery === undefined ? '' : `?thread_id=${threadQuery}`}`, {
      method: 'DELETE',
    });
    if (!res.ok && res.status !== 204) {
      error('fluxer webhook delete error:', res.status, await res.text());
    }
  } catch (e) {
    error('failed to delete fluxer webhook message:', e);
  } finally {
    dToF.delete(m.id);
    fToD.delete(fluxerId);
  }
};

const onFluxerMessageUpdate = async (_oldMsg: any, newMsg: any): Promise<void> => {
  const m = newMsg.partial ? await newMsg.fetch().catch(() => newMsg) : newMsg;
  const discordId = fToD.get(m.id);
  if (!discordId) return;
  const whInfo = linkFor(whMapFluxer, fluxer, m.channelId);
  if (!whInfo) return;
  const targetInfo = whMapDiscord[whInfo.targetChannelID];
  if (!targetInfo) return;
  const threadId = getPairedThread(m.channelId);
  try {
    await getDiscordWH(targetInfo).editMessage(discordId, {
      content: (convertEmojis(m.content ?? '', guildOfChannel(discord, whInfo.targetChannelID)) + stickerLinks(m.stickers)).slice(0, 2000),
      embeds: m.embeds,
      allowedMentions: { parse: [] },
      ...(threadId === undefined ? {} : { threadId }),
    });
  } catch (e: any) {
    if (e?.code === 10008 || e?.status === 404) {
      fToD.delete(m.id);
      dToF.delete(discordId);
    }
    error('failed to edit discord webhook message:', e);
  }
};

const onFluxerMessageDelete = async (m: Message | { id: Snowflake, channelId: Snowflake }): Promise<void> => {
  const discordId = fToD.get(m.id);
  if (!discordId) return;
  const whInfo = linkFor(whMapFluxer, fluxer, m.channelId);
  if (!whInfo) return;
  const targetInfo = whMapDiscord[whInfo.targetChannelID];
  if (!targetInfo) return;
  try {
    await getDiscordWH(targetInfo).deleteMessage(discordId, getPairedThread(m.channelId));
  } catch (e) {
    error('failed to delete discord webhook message:', e);
  } finally {
    fToD.delete(m.id);
    dToF.delete(discordId);
  }
};

export const getSyncPairs = (): Array<{ discordChannelId: string, fluxerChannelId: string }> =>
  Object.keys(whMapDiscord).map(discordChannelId => ({
    discordChannelId,
    fluxerChannelId: whMapDiscord[discordChannelId]?.targetChannelID ?? '',
  }));

export const setupFluxSync = (): void => {
  discord.on('messageCreate', onDiscordMessage);
  fluxer.on('messageCreate', onFluxerMessage);
  discord.on('messageUpdate', (o, n) => void onDiscordMessageUpdate(o, n));
  discord.on('messageDelete', m => void onDiscordMessageDelete(m));
  fluxer.on('messageUpdate', (o, n) => void onFluxerMessageUpdate(o, n));
  fluxer.on('messageDelete', m => void onFluxerMessageDelete(m));
  // ペアのスレッドがどちらかで消えたら対応を外し、次のメッセージで作り直せるようにする
  const dropThreadPair = (t: { id: Snowflake }) => {
    if (getPairedThread(t.id) === undefined) return;
    unlinkThread(t.id);
    void saveThreadPairs();
  };
  discord.on('threadDelete', dropThreadPair);
  fluxer.on('threadDelete', dropThreadPair);
  bridgeReactions(discord, fluxer, dToF, whMapDiscord);
  bridgeReactions(fluxer, discord, fToD, whMapFluxer);
};
