// SPDX-License-Identifier: AGPL-3.0-or-later

/// プロバイダの選択と、会話セッションの作成。
/// プロバイダを足すときは、`PROVIDERS` (types.ts) に名前を、ここの `factories` に作り方を足す
/// (片方だけ足すと型エラーになる)。

import { settings } from '../config.ts';
import { OpenAICompatChat } from './openai/session.ts';
import { buildSystemPrompt } from './prompt.ts';
import { RakutenAIChat } from './rakuten.ts';
import { toolSpec } from './tools/mod.ts';
import { isProviderName, type ChatSession, type ProviderName } from './types.ts';

/** ユーザーがプロバイダを選んでいないときに使うもの (設定が不正なら rakutenai) */
export const defaultProvider = (): ProviderName => {
  const name = settings.ai.defaultProvider();
  return isProviderName(name) ? name : 'rakutenai';
};

/** 会話の場所。openai ではシステムプロンプトに添える */
export interface ChatPlace {
  guildName?: string,
  channelName?: string,
}

/**
 * プロバイダごとの、セッションの作り方。
 * - rakutenai: 履歴もツールもサーバー側
 * - openai: 履歴はこちらで持ち、ツール (function calling) もこちらから渡す
 */
const factories: Record<ProviderName, (place: ChatPlace) => ChatSession | Promise<ChatSession>> = {
  rakutenai: () => RakutenAIChat.create(),
  openai: place => {
    const chat = new OpenAICompatChat(settings.ai.openai(), toolSpec);
    if (place.guildName !== undefined && place.channelName !== undefined) {
      chat.setServerContext(place.guildName, place.channelName);
    }
    return chat;
  },
};

/** 新しいセッションを作る */
export const createChatSession = async (provider: ProviderName, place: ChatPlace = {}): Promise<ChatSession> =>
  factories[provider](place);

/**
 * セッションを作り、システムプロンプトを渡す。
 *
 * システムプロンプトを受け取れないプロバイダ (rakutenai) では、最初の入力の先頭に
 * 連結して渡すことになるので、その文面を `preamble` として返す (受け取れるなら空文字)。
 */
export const openChat = async (provider: ProviderName, place: ChatPlace = {}): Promise<{ chat: ChatSession, preamble: string }> => {
  const systemPrompt = await buildSystemPrompt(provider);
  const chat = await createChatSession(provider, place);
  if (chat.setSystemPrompt === undefined) return { chat, preamble: systemPrompt };
  chat.setSystemPrompt(systemPrompt);
  return { chat, preamble: '' };
};
