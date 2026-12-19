// SPDX-License-Identifier: AGPL-3.0-or-later

/// MiQ (Make it a Quote): Fluxer で、メッセージに「めいく」か「make」と返信すると引用画像を作る。

import { OpenMiQ } from '@makeitaquote/openmiq';
import type { Message, OmitPartialGroupDMChannel } from 'discord.js';
import { fluxer } from './clients.ts';
import { settings } from './config.ts';
import { error } from './log.ts';

const onMessage = async (m: OmitPartialGroupDMChannel<Message>): Promise<void> => {
  if (m.author.bot) return;
  if (!(m.content === 'めいく' || m.content === 'make')) return;
  if (!m.reference?.messageId) return;
  try {
    m.channel.sendTyping().catch(() => {});
    const replied = await m.channel.messages.fetch(m.reference.messageId);
    const miq = new OpenMiQ({
      apiKey: settings.miq.token()!,
      baseUrl: settings.miq.baseUrl(),
    }).setFromMessage(replied).setColor(true);
    await m.reply(await miq.toURL());
  } catch (e) {
    error(m.id, ': miq failed\n', e);
    await m.reply(`ERROR:\n\`\`\`\n${e}\n\`\`\``).catch(() => {});
  }
};

export const setupMiq = (): void => {
  fluxer.on('messageCreate', m => void onMessage(m));
};
