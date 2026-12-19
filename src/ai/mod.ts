// SPDX-License-Identifier: AGPL-3.0-or-later

/// Mention-triggered AI assistant (RakutenAI / OpenAI互換API).
///
/// ここは入口だけを持つ。
/// - 反応する条件とコマンド: このファイルと commands.ts
/// - 会話の保管と順番: sessions.ts
/// - モデルに渡す入力: input.ts
/// - モデルの回し方: agent.ts (バックグラウンドジョブと共通)
/// - Discord への出し方: reply.ts

import { TextChannel, ThreadChannel, type Message, type OmitPartialGroupDMChannel, type Snowflake } from 'discord.js';
import { DISCORD_USER_ID, discord, FLUXER_USER_ID, fluxer } from '../clients.ts';
import { error, info } from '../log.ts';
import { connectAllMcp } from '../mcp/registry.ts';
import { runAgent } from './agent.ts';
import { runCommand } from './commands.ts';
import { buildInput } from './input.ts';
import { getUserProvider, loadPrefs } from './prefs.ts';
import { defaultProvider } from './providers.ts';
import { Reply, showTyping } from './reply.ts';
import { conversationFor, conversationKey, dropConversation, inTurn } from './sessions.ts';

type Incoming = OmitPartialGroupDMChannel<Message<boolean>>;

const BAN_LIST: Snowflake[] = [
  '780271314086526986', // たまね, なんか前abuseしてたので
  '851357394976899116', // Rion, よくわからん
  '665828120330240001', // noname, abuseされたので
];

/** 反応するメッセージか: 人の発言で、瑞稀へのメンションか名前を含み、サーバーのテキストチャンネルかスレッド */
const isForMizuki = (m: Incoming): boolean =>
  !m.author.bot
  && (m.mentions.users.has(DISCORD_USER_ID) || m.mentions.users.has(FLUXER_USER_ID) || /mizuki|瑞稀/i.test(m.content))
  && (m.channel instanceof TextChannel || m.channel instanceof ThreadChannel)
  && m.guild !== null
  && !BAN_LIST.includes(m.author.id);

/** 失敗をユーザーに知らせる。知らせられなくてもログには残す */
const reportError = async (m: Incoming, e: unknown): Promise<void> => {
  error(m.id, ': An error occurred during processing\n', e);
  await m.reply(`ERROR:\n\`\`\`\n${e}\n\`\`\``).catch(sendError => error(m.id, ': failed to report the error\n', sendError));
};

/** メッセージ 1 件を処理する (messageCreate のハンドラ) */
export const handleMessage = async (m: Incoming): Promise<void> => {
  if (!isForMizuki(m)) return;

  const key = conversationKey(m);
  if (await runCommand(m, key)) return;

  try {
    // ユーザー単位の設定 > 既定のプロバイダ
    const conversation = await conversationFor(key, () => getUserProvider(m.author.id) ?? defaultProvider(), {
      guildName: m.guild?.name,
      channelName: m.channel.isDMBased() ? undefined : m.channel.name,
    });

    await inTurn(conversation, async () => {
      // 失敗の報告まで順番の中で済ませる (次の依頼の文脈に、この報告が入るように)
      try {
        info(m.id, ': start');
        showTyping(m);

        const contents = await buildInput(m, conversation);
        conversation.preamble = '';

        const reply = new Reply(m);
        const result = await runAgent(conversation.chat, contents, { msg: m }, {
          tickEvery: 7,
          onTick: () => showTyping(m),
          onEvent: event => {
            // モデルからエラーが返った会話は続けられないので、その場で破棄する (次の依頼で作り直す)
            if (event.type === 'error') dropConversation(key, conversation);
            return reply.onEvent(event);
          },
        });

        await reply.finish(conversation.chat.label, result);
        conversation.lastIds = reply.sentIds;
      } catch (e) {
        await reportError(m, e);
      }
    });
  } catch (e) {
    await reportError(m, e);
  }
};

export const setupAI = (): void => {
  discord.on('messageCreate', handleMessage);
  fluxer.on('messageCreate', handleMessage);
  void loadPrefs();
  void connectAllMcp().catch(e => error('mcp setup failed:', e));
};
