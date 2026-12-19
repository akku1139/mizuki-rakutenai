// SPDX-License-Identifier: AGPL-3.0-or-later

/// 1 回の依頼でモデルに渡す入力 (文脈・記憶・添付ファイル) の組み立て。

import { MessageReferenceType, type Message, type OmitPartialGroupDMChannel } from 'discord.js';
import { DISCORD_USER_ID, FLUXER_USER_ID } from '../clients.ts';
import { error, log } from '../log.ts';
import { recall } from '../memory/recall.ts';
import { loadMemory } from '../memory/store.ts';
import { createFileFromUrl, getFileName } from '../utils.ts';
import { buildContextBlock } from './context.ts';
import { embedImageUrls } from './embeds.ts';
import type { Conversation } from './sessions.ts';
import type { ChatContents, ChatFile, ChatSession } from './types.ts';

type Incoming = OmitPartialGroupDMChannel<Message<boolean>>;

/** 直近のメッセージを何件まで文脈に入れるか */
const RECENT_MESSAGES = 35;

/** The message and the messages forwarded in it, whose attachments and embeds live in the snapshots. */
const withSnapshots = (m: Message<boolean>) => [m, ...m.messageSnapshots.values()];

/**
 * The replied-to message and the posts by the same author around it,
 * which often carry the images or links the question is about.
 * Replies to our own messages are skipped; the conversation already has them.
 */
const fetchRepliedMessages = async (m: Incoming): Promise<Message<boolean>[]> => {
  // 転送も reference を持つが、中身は messageSnapshots にある
  if (!m.reference || m.reference.type === MessageReferenceType.Forward || m.reference.channelId !== m.channelId) return [];
  const refId = m.reference.messageId;
  if (!refId) return [];
  try {
    const ref = await m.channel.messages.fetch(refId);
    if (ref.author.id === DISCORD_USER_ID || ref.author.id === FLUXER_USER_ID) return [];
    const around = await m.channel.messages.fetch({ around: refId, limit: 10 });
    return [...around.values()]
      .filter(msg => msg.author.id === ref.author.id && msg.id !== m.id)
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  } catch (e) {
    error('failed to fetch the replied message:', e);
    return [];
  }
};

/** 直近のメッセージ。前回の自分の返信より後のものだけを、古い順に */
const fetchRecentMessages = async (m: Incoming, lastReplyId: string | undefined): Promise<Message<boolean>[]> => {
  const recent = await m.channel.messages.fetch({ limit: RECENT_MESSAGES, before: m.id });
  return [...recent.values()]
    .filter(msg => !lastReplyId || BigInt(msg.id) > BigInt(lastReplyId))
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
};

/** 覚えていること (ChatGPT の user memory と同じく、検索せず毎ターン常駐させる) */
const recallFor = async (m: Incoming, replied: Message<boolean>[]): Promise<string> => {
  if (m.guild === null) return '';
  try {
    return recall({
      memory: await loadMemory(m.guild.id),
      userId: m.author.id,
      text: [m.content, ...replied.map(r => r.content)].join('\n'),
    }).text;
  } catch (e) {
    // 記憶が読めなくても会話は止めない
    error('memory recall failed:', e);
    return '';
  }
};

/**
 * モデルに渡すファイル。
 * - 依頼のメッセージの添付 (転送されたものを含む): 取れなければ依頼ごと失敗させる
 * - embed の画像 (リンクのプレビューなど) と返信先の添付: 取れなかったものは飛ばす
 */
const collectFiles = async (m: Incoming, replied: Message<boolean>[], chat: ChatSession): Promise<ChatFile[]> => {
  const attached = await Promise.all(withSnapshots(m).flatMap(s => [...s.attachments.values()]).map(async f => {
    log('file:', f.url, f.name);
    const file = await createFileFromUrl(f.proxyURL, f.name);
    return chat.uploadFile({ file, isImage: file.type.startsWith('image/') });
  }));

  const extraSources = [
    ...[m, ...replied].flatMap(msg => embedImageUrls(withSnapshots(msg).flatMap(s => s.embeds))
      .map(url => ({ url, name: getFileName(url) || 'image', imageOnly: true }))),
    ...replied.flatMap(msg => withSnapshots(msg).flatMap(s => [...s.attachments.values()]))
      .map(a => ({ url: a.proxyURL, name: a.name, imageOnly: false })),
  ];
  const extra = await Promise.all(extraSources.map(async ({ url, name, imageOnly }) => {
    try {
      log('file:', url, name);
      const file = await createFileFromUrl(url, name);
      const isImage = file.type.startsWith('image/');
      if (imageOnly && !isImage) return undefined;
      return await chat.uploadFile({ file, isImage });
    } catch (e) {
      error('failed to load a file:', url, e);
      return undefined;
    }
  }));
  return [...attached, ...extra.filter(f => f !== undefined)];
};

/**
 * 入力を組み立てる。本文は「(最初だけ) システムプロンプト + 記憶の抜粋 + 文脈」の順。
 * 記憶と文脈はターンごとに変わるので、システムプロンプトではなくこちらに置く
 * (システムプロンプトを変えると prefix cache が壊れる)。
 */
export const buildInput = async (m: Incoming, { chat, lastIds, preamble }: Conversation): Promise<ChatContents> => {
  const recent = await fetchRecentMessages(m, lastIds.at(-1));
  const replied = await fetchRepliedMessages(m);
  const contextBlock = buildContextBlock(m, recent, lastIds, preamble.length, replied);
  const memoryBlock = await recallFor(m, replied);
  const files = await collectFiles(m, replied, chat);

  const text = preamble + memoryBlock + (memoryBlock === '' ? '' : '\n') + contextBlock;
  log(m.id, `[${chat.label}]`, text);
  return [
    { type: 'text', text },
    ...files.map(file => ({ type: 'file' as const, file })),
  ];
};
