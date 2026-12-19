// SPDX-License-Identifier: AGPL-3.0-or-later

/// メンションで呼ぶコマンド (clear / chatlist / aimodel)。

import type { Message } from 'discord.js';
import { DISCORD_USER_ID, FLUXER_USER_ID } from '../clients.ts';
import { getUserProvider, setUserProvider } from './prefs.ts';
import { defaultProvider } from './providers.ts';
import { dropConversation, getAIStatus } from './sessions.ts';
import { isProviderName, PROVIDERS } from './types.ts';

const MENTIONS = [`<@${DISCORD_USER_ID}>`, `<@${FLUXER_USER_ID}>`];

/** `<@瑞稀> <コマンド>` とだけ書かれているか */
const isCommand = (content: string, command: string): boolean =>
  MENTIONS.some(mention => content === `${mention} ${command}`);

const providerList = (): string => PROVIDERS.map(x => `\`${x}\``).join(', ');

/**
 * コマンドなら実行して `true` を返す。コマンドでなければ何もせず `false`。
 * `key` は発言した人のこのチャンネルでの会話。
 */
export const runCommand = async (m: Message, key: string): Promise<boolean> => {
  if (isCommand(m.content, 'clear')) {
    dropConversation(key);
    await m.reply('chat context destroyed.');
    return true;
  }

  if (isCommand(m.content, 'chatlist')) {
    const { waiting, processing, sessions } = getAIStatus();
    const list = JSON.stringify(sessions.map(s => [s.key, s.provider, s.label]), null, 2);
    await m.reply(`job queue: \`{ waiting: ${waiting}, processing : ${processing} }\`\ncontext list:\n\`\`\`json\n${list}\n\`\`\``);
    return true;
  }

  // aimodel [provider]: 呼び出したユーザーのAIバックエンドを表示/切り替える (=aimodel でも可)
  const model = m.content.match(`^<@(${DISCORD_USER_ID}|${FLUXER_USER_ID})> =?aimodel(\\s+(\\S+))?$`);
  if (model === null) return false;
  const provider = model[3];
  if (provider === undefined) {
    const current = getUserProvider(m.author.id) ?? defaultProvider();
    await m.reply(`your AI model: \`${current}\`\navailable: ${providerList()}\nusage: \`@bot aimodel <provider>\``);
    return true;
  }
  if (!isProviderName(provider)) {
    await m.reply(`unknown provider: \`${provider}\`\navailable: ${providerList()}`);
    return true;
  }
  try {
    await setUserProvider(m.author.id, provider); // 永続化
    dropConversation(key);                        // 履歴はリセットして新モデルで開始
    await m.reply(`AI model switched to \`${provider}\`. chat context was reset.`);
  } catch (e) {
    await m.reply(`failed to switch: ${e}`);
  }
  return true;
};
