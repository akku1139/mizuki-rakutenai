// SPDX-License-Identifier: AGPL-3.0-or-later

/// メンションで呼ぶコマンド (clear / chatlist / aimodel)。

import type { Message } from 'discord.js';
import { DISCORD_USER_ID, FLUXER_USER_ID } from '../clients.ts';
import { getUserProvider, setUserProvider } from './prefs.ts';
import { defaultProvider } from './providers.ts';
import { dropConversation, getAIStatus } from './sessions.ts';
import { isProviderName, PROVIDERS } from './types.ts';

/** コマンド 1 つ。`<@瑞稀> <pattern>` とだけ書かれた発言で動く */
interface Command {
  /** メンションの後ろに続く部分 (正規表現)。丸括弧で囲んだ部分が `args` に入る */
  pattern: string,
  /** `key` は発言した人のこのチャンネルでの会話 */
  run(m: Message, key: string, args: Array<string | undefined>): Promise<void>,
}

const providerList = (): string => PROVIDERS.map(x => `\`${x}\``).join(', ');

const clear: Command = {
  pattern: 'clear',
  run: async (m, key) => {
    dropConversation(key);
    await m.reply('chat context destroyed.');
  },
};

const chatlist: Command = {
  pattern: 'chatlist',
  run: async m => {
    const { waiting, processing, sessions } = getAIStatus();
    const list = JSON.stringify(sessions.map(s => [s.key, s.provider, s.label]), null, 2);
    await m.reply(`job queue: \`{ waiting: ${waiting}, processing : ${processing} }\`\ncontext list:\n\`\`\`json\n${list}\n\`\`\``);
  },
};

/** aimodel [provider]: 呼び出したユーザーのAIバックエンドを表示/切り替える (=aimodel でも可) */
const aimodel: Command = {
  pattern: '=?aimodel(?:\\s+(\\S+))?',
  run: async (m, key, [provider]) => {
    if (provider === undefined) {
      const current = getUserProvider(m.author.id) ?? defaultProvider();
      await m.reply(`your AI model: \`${current}\`\navailable: ${providerList()}\nusage: \`@bot aimodel <provider>\``);
      return;
    }
    if (!isProviderName(provider)) {
      await m.reply(`unknown provider: \`${provider}\`\navailable: ${providerList()}`);
      return;
    }
    try {
      await setUserProvider(m.author.id, provider); // 永続化
      dropConversation(key);                        // 履歴はリセットして新モデルで開始
      await m.reply(`AI model switched to \`${provider}\`. chat context was reset.`);
    } catch (e) {
      await m.reply(`failed to switch: ${e}`);
    }
  },
};

/** コマンドを足すときは、ここに並べる */
const commands = [clear, chatlist, aimodel].map(command => ({
  command,
  matcher: new RegExp(`^<@(?:${DISCORD_USER_ID}|${FLUXER_USER_ID})> ${command.pattern}$`),
}));

/** コマンドなら実行して `true` を返す。コマンドでなければ何もせず `false` */
export const runCommand = async (m: Message, key: string): Promise<boolean> => {
  for (const { command, matcher } of commands) {
    const match = matcher.exec(m.content);
    if (match === null) continue;
    await command.run(m, key, match.slice(1));
    return true;
  }
  return false;
};
