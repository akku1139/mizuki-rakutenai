// SPDX-License-Identifier: AGPL-3.0-or-later

/// 会話の保管と、同じ会話への依頼の直列化。
///
/// 会話は「チャンネル × ユーザー」ごとに 1 つ。同じ会話への依頼は 1 件ずつ順番に処理し、
/// 別の会話は並行して処理する。

import type { Message, Snowflake } from 'discord.js';
import { whMapFluxer } from '../fluxsync/state.ts';
import { openChat, type ChatPlace } from './providers.ts';
import type { ChatSession, ProviderName } from './types.ts';

export interface Conversation {
  chat: ChatSession,
  provider: ProviderName,
  /** 前回の返信として送ったメッセージ (これより後の発言だけを文脈に入れる) */
  lastIds: Snowflake[],
  /**
   * 最初の入力の先頭に連結するシステムプロンプト (システムプロンプトを受け取れない
   * プロバイダ用)。一度送ったら空にする
   */
  preamble: string,
  /** 直前の依頼が終わると解決する。次の依頼はこれを待つ */
  queue: Promise<void>,
}

const conversations = new Map<string, Promise<Conversation>>();
/** 管理パネルと chatlist に見せる、作り終えた会話 */
const ready = new Map<string, Conversation>();

let waiting = 0;
let processing = 0;

/**
 * 会話のキー。Fluxer の同期チャンネルは同期先の Discord チャンネルの ID に揃えるので、
 * どちらから話しかけても同じ会話が続く。
 */
export const conversationKey = (m: Message): string => {
  const channelKey = whMapFluxer[m.channelId] ? whMapFluxer[m.channelId]!.targetChannelID : m.channelId;
  return `${channelKey}:${m.author.id}`;
};

/**
 * 会話を取り出す。無ければ作る。
 * 作っている途中に同じ会話への依頼が来ても、2 つ目を作らないよう Promise で持つ。
 */
export const conversationFor = (key: string, provider: () => ProviderName, place: ChatPlace): Promise<Conversation> => {
  const existing = conversations.get(key);
  if (existing !== undefined) return existing;
  const name = provider();
  const created = openChat(name, place).then((opened): Conversation => {
    const conversation = { ...opened, provider: name, lastIds: [], queue: Promise.resolve() };
    // 作っている間に破棄 (clear) されていたら、一覧には出さない
    if (conversations.get(key) === created) ready.set(key, conversation);
    return conversation;
  });
  conversations.set(key, created);
  // 作れなかった会話を残さない (次の依頼で作り直す)
  created.catch(() => { if (conversations.get(key) === created) conversations.delete(key); });
  return created;
};

/** 会話を破棄する。`only` を渡したときは、その会話がまだ保管されている場合だけ破棄する */
export const dropConversation = (key: string, only?: Conversation): void => {
  if (only !== undefined && ready.get(key) !== only) return;
  conversations.delete(key);
  ready.delete(key);
};

/** 同じ会話への依頼を、来た順に 1 件ずつ実行する */
export const inTurn = async (conversation: Conversation, task: () => Promise<void>): Promise<void> => {
  const previous = conversation.queue;
  let release: () => void = () => {};
  conversation.queue = new Promise(resolve => { release = resolve; });
  waiting++;
  await previous;
  waiting--;
  processing++;
  try {
    await task();
  } finally {
    processing--;
    release();
  }
};

/** 待ち・処理中の件数と、会話の一覧 (管理パネルと chatlist 用) */
export const getAIStatus = (): { waiting: number, processing: number, sessions: Array<{ key: string, provider: string, label: string }> } => ({
  waiting,
  processing,
  sessions: [...ready].map(([key, c]) => ({ key, provider: c.provider, label: c.chat.label })),
});
