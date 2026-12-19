// SPDX-License-Identifier: AGPL-3.0-or-later

/// Bridges channels between Discord and Fluxer via webhooks.
///
/// 同期する 2 つのチャンネルそれぞれに webhook を作り、相手側の投稿をその webhook で
/// 投稿し直す。編集・削除・リアクションは、メモリ上のメッセージ ID の対応表で追う。

import {
  WebhookClient,
  type Client,
  type Guild,
  type Message,
  type MessageReaction,
  type OmitPartialGroupDMChannel,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type Snowflake,
  type TextChannel,
  type User as DiscordUser,
} from 'discord.js';
import { discord, fluxer } from '../clients.ts';
import { settings } from '../config.ts';
import { error, log } from '../log.ts';
import { saveWhMap, whMapDiscord, whMapFluxer, type WebhookLink } from './state.ts';

// TODO:
// m.type === MessageType.UserJoin

type Incoming = OmitPartialGroupDMChannel<Message>;
type Edited = OmitPartialGroupDMChannel<Message | PartialMessage>;

/** 対応表に持つメッセージの数 (各方向) */
const MAX_LINKED_MESSAGES = 5000;
/** Discord の本文の上限 */
const DISCORD_CONTENT_CHARS = 2000;

/**
 * メッセージ ID の対応表。元の投稿と転送した投稿を、両方向に引けるようにしてある。
 * Lost on restart, and reactions only fire while discord.js still caches the message.
 */
const dToF = new Map<Snowflake, Snowflake>();
const fToD = new Map<Snowflake, Snowflake>();

const linkMessages = (discordId: Snowflake, fluxerId: Snowflake): void => {
  dToF.set(discordId, fluxerId);
  fToD.set(fluxerId, discordId);
  for (const m of [dToF, fToD]) {
    if (m.size <= MAX_LINKED_MESSAGES) continue;
    const oldest = m.keys().next();
    if (!oldest.done) m.delete(oldest.value);
  }
};

const unlinkMessages = (discordId: Snowflake, fluxerId: Snowflake): void => {
  dToF.delete(discordId);
  fToD.delete(fluxerId);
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

/** Fluxer の webhook を直接叩く (添付ファイルを multipart で送るため、discord.js を通さない) */
const fluxerWebhook = (info: WebhookLink, path: string, init: RequestInit): Promise<Response> =>
  fetch(`${settings.fluxer.apiBase()}/webhooks/${info.whID}/${info.whToken}${path}`, init);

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

/**
 * 転送に使う webhook を引く。
 * 同期していないチャンネルの投稿と、同期用の webhook 自身の投稿 (転送されてきたもの) は対象外。
 *
 * @param links 投稿されたチャンネル側の対応表
 * @param peerLinks 相手側の対応表
 */
const routeOf = (
  links: Record<string, WebhookLink>,
  peerLinks: Record<string, WebhookLink>,
  m: { channelId: Snowflake, author?: { id: Snowflake } | null },
): { link: WebhookLink, target: WebhookLink } | undefined => {
  const link = links[m.channelId];
  if (!link || m.author?.id === link.whID) return undefined;
  const target = peerLinks[link.targetChannelID];
  if (!target) {
    error('fluxsync: no webhook for the linked channel', link.targetChannelID);
    return undefined;
  }
  return { link, target };
};

/** Fluxer に送る本文 */
const contentForFluxer = (m: Edited, link: WebhookLink): string =>
  convertEmojis(m.content ?? '', guildOfChannel(fluxer, link.targetChannelID)) + stickerLinks(m.stickers);

/** Discord に送る本文。Discord の webhook は返信できないので、返信先のリンクを先頭に付ける */
const contentForDiscord = (m: Edited, link: WebhookLink): string => {
  const guild = guildOfChannel(discord, link.targetChannelID);
  const repliedId = fToD.get(m.reference?.messageId ?? '');
  const replyLine = repliedId === undefined || guild === undefined ? ''
    : `-# ↩ https://discord.com/channels/${guild.id}/${link.targetChannelID}/${repliedId}\n`;
  return (replyLine + convertEmojis(m.content ?? '', guild) + stickerLinks(m.stickers)).slice(0, DISCORD_CONTENT_CHARS);
};

const onDiscordMessage = async (m: Incoming): Promise<void> => {
  const route = routeOf(whMapDiscord, whMapFluxer, m);
  if (route === undefined) return;
  log('sending a message to fluxer:', m.id);
  const repliedId = dToF.get(m.reference?.messageId ?? '');

  const formData = new FormData();
  formData.append('payload_json', JSON.stringify({
    allowed_mentions: {
      parse: [], // とりあえずメンション無し
    },
    message_reference: repliedId === undefined ? undefined : { message_id: repliedId },
    username: `${m.member?.nickname ?? m.author.displayName}#Discord`,
    avatar_url: m.member?.avatarURL() ?? m.author.avatarURL() ?? void 0,
    content: contentForFluxer(m, route.link),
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

  const res = await fluxerWebhook(route.target, '?wait=true', { method: 'POST', body: formData });
  if (!res.ok) {
    // Error bodies are not always JSON, e.g. a proxy 502.
    error('fluxer webhook error:', res.status, await res.text());
    return;
  }
  linkMessages(m.id, (await res.json() as { id: Snowflake }).id);
};

/** `=syncsetup <Discord のチャンネル ID>`: このチャンネルと Discord のチャンネルを同期する */
const setupSync = async (m: Incoming): Promise<void> => {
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
  await m.reply(`link channel between https://discord.com/channels/${settings.discord.guildId()}/${distCh} and https://fluxer.app/channels/${settings.fluxer.guildId()}/${m.channelId}`);
};

const isSetupCommand = (m: Incoming): boolean =>
  m.author.id === settings.fluxsync.setupAllowedUserId() && (m.content === '=syncsetup' || m.content.startsWith('=syncsetup '));

const onFluxerMessage = async (m: Incoming): Promise<void> => {
  // 設定コマンドは、まだ同期していないチャンネルでだけ受け付ける
  if (!whMapFluxer[m.channelId] && isSetupCommand(m)) return setupSync(m);
  const route = routeOf(whMapFluxer, whMapDiscord, m);
  if (route === undefined) return;
  log('sending a message to discord:', m.id);
  const sent = await getDiscordWH(route.target).send({
    allowedMentions: {
      parse: [], // とりあえずメンション無し
    },
    username: `${m.member?.nickname ?? m.author.displayName}#Fluxer`,
    avatarURL: m.member?.avatarURL() ?? m.author.avatarURL() ?? void 0,
    content: contentForDiscord(m, route.link),
    embeds: m.embeds,
    files: [...m.attachments.values()],
    tts: m.tts,
    withComponents: false,
  });
  linkMessages(sent.id, m.id);
};

/** 編集イベントの新しい方は中身が欠けていることがあるので、取り直す (取れなければそのまま使う) */
const complete = async (m: Edited): Promise<Edited> =>
  (m.partial ? await m.fetch().catch(() => m) as Edited : m);

const onDiscordMessageUpdate = async (updated: Edited): Promise<void> => {
  const m = await complete(updated);
  const fluxerId = dToF.get(m.id);
  const route = routeOf(whMapDiscord, whMapFluxer, m);
  if (fluxerId === undefined || route === undefined) return;
  const res = await fluxerWebhook(route.target, `/messages/${fluxerId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: contentForFluxer(m, route.link),
      embeds: m.embeds,
      allowed_mentions: { parse: [] },
    }),
  });
  if (res.ok) return;
  // 転送先が消されていたら、対応を忘れる
  if (res.status === 404) unlinkMessages(m.id, fluxerId);
  error('fluxer webhook edit error:', res.status, await res.text());
};

const onFluxerMessageUpdate = async (updated: Edited): Promise<void> => {
  const m = await complete(updated);
  const discordId = fToD.get(m.id);
  const route = routeOf(whMapFluxer, whMapDiscord, m);
  if (discordId === undefined || route === undefined) return;
  try {
    await getDiscordWH(route.target).editMessage(discordId, {
      content: contentForDiscord(m, route.link),
      embeds: m.embeds,
      allowedMentions: { parse: [] },
    });
  } catch (e) {
    // 転送先が消されていたら、対応を忘れる
    const { code, status } = e as { code?: number, status?: number };
    if (code === 10008 || status === 404) unlinkMessages(discordId, m.id);
    throw e;
  }
};

// 削除: 対応は必ず忘れる。相手側を消すのは、元の投稿が消されたときだけ
// (転送された投稿が消されても、相手側の元の投稿は webhook では消せない)

const onDiscordMessageDelete = async (m: Edited): Promise<void> => {
  const fluxerId = dToF.get(m.id);
  if (fluxerId === undefined) return;
  unlinkMessages(m.id, fluxerId);
  const route = routeOf(whMapDiscord, whMapFluxer, m);
  if (route === undefined) return;
  const res = await fluxerWebhook(route.target, `/messages/${fluxerId}`, { method: 'DELETE' });
  if (!res.ok) error('fluxer webhook delete error:', res.status, await res.text());
};

const onFluxerMessageDelete = async (m: Edited): Promise<void> => {
  const discordId = fToD.get(m.id);
  if (discordId === undefined) return;
  unlinkMessages(discordId, m.id);
  const route = routeOf(whMapFluxer, whMapDiscord, m);
  if (route === undefined) return;
  await getDiscordWH(route.target).deleteMessage(discordId);
};

const bridgeReactions = (from: Client, to: Client, idMap: Map<Snowflake, Snowflake>, whMap: Record<string, WebhookLink>): void => {
  const handle = async (r: MessageReaction | PartialMessageReaction, u: DiscordUser | PartialUser, remove: boolean) => {
    // Our own mirrored reaction is in the count too.
    if (u.bot || (remove && (r.count ?? 0) - (r.me ? 1 : 0) > 0)) return;
    const targetId = idMap.get(r.message.id);
    const wh = whMap[r.message.channelId];
    if (targetId === undefined || !wh) return;
    const ch = await to.channels.fetch(wh.targetChannelID);
    if (!ch?.isTextBased()) return;
    const msg = await ch.messages.fetch(targetId);
    const emoji = r.emoji.id === null ? r.emoji.name : msg.guild?.emojis.cache.find(e => e.name === r.emoji.name);
    if (!emoji) return;
    if (remove) await msg.reactions.cache.get(typeof emoji === 'string' ? emoji : emoji.id)?.users.remove();
    else await msg.react(emoji);
  };
  from.on('messageReactionAdd', (r, u) => void handle(r, u, false).catch(e => error('fluxsync: failed to mirror a reaction:', e)));
  from.on('messageReactionRemove', (r, u) => void handle(r, u, true).catch(e => error('fluxsync: failed to mirror a reaction:', e)));
};

export const getSyncPairs = (): Array<{ discordChannelId: string, fluxerChannelId: string }> =>
  Object.entries(whMapDiscord).map(([discordChannelId, link]) => ({
    discordChannelId,
    fluxerChannelId: link.targetChannelID,
  }));

/** 転送の失敗で bot を止めない (ログに残して続ける) */
const guarded = <A extends unknown[]>(what: string, handler: (...args: A) => Promise<void>) =>
  (...args: A): void => void handler(...args).catch(e => error(`fluxsync: failed to ${what}:`, e));

export const setupFluxSync = (): void => {
  discord.on('messageCreate', guarded('send a message to fluxer', onDiscordMessage));
  fluxer.on('messageCreate', guarded('send a message to discord', onFluxerMessage));
  discord.on('messageUpdate', guarded('edit a message on fluxer', (_old, updated) => onDiscordMessageUpdate(updated)));
  fluxer.on('messageUpdate', guarded('edit a message on discord', (_old, updated) => onFluxerMessageUpdate(updated)));
  discord.on('messageDelete', guarded('delete a message on fluxer', onDiscordMessageDelete));
  fluxer.on('messageDelete', guarded('delete a message on discord', onFluxerMessageDelete));
  bridgeReactions(discord, fluxer, dToF, whMapDiscord);
  bridgeReactions(fluxer, discord, fToD, whMapFluxer);
};
