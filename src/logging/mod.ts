// SPDX-License-Identifier: AGPL-3.0-or-later
import { log, info, warn, error } from '../log.ts';

/// Posts message/member events to log webhooks (Discord and Fluxer).

import { WebhookClient, type Client } from 'discord.js';
import process from 'node:process';
import { discord, fluxer } from '../clients.ts';
import { config, get } from '../config.ts';
import { hiResAvatar } from '../utils.ts';

interface LogConfig {
  client: Client,
  guildId: string,
  webhook: WebhookClient,
  footerText: string,
  doNotCheckBot: boolean,
}

const logwh = new WebhookClient({ url: get(config, 'discord.logWebhookUrl', process.env['DISCORD_LOG_WEBHOOK'])! });
const evexID = get(config, 'discord.guildId', '1255359848644608035');
const evexIDFluxer = get(config, 'fluxer.guildId', '1493971310876907609');

const logwhFluxer = new WebhookClient({ id: get(config, 'fluxer.logWebhookId', process.env['FLUXER_LOG_WEBHOOK_ID'])!, token: get(config, 'fluxer.logWebhookToken', process.env['FLUXER_LOG_WEBHOOK_TOKEN'])! }, {
  rest: {
     api: 'https://api.fluxer.app',
     version: '1',
     cdn: 'https://fluxerusercontent.com'
   },
});

/** Discord embed color numbers are shared with Fluxer as-is. */
const COLORS = {
  delete: 0xd0021a,
  edit: 0x7dd321,
  join: 0x21d3c2,
  leave: 0xd3c821,
} as const;

/** Discord rejects the whole embed when a field exceeds its limit. */
const truncate = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max - 1) + '…';

/** A field value (max 1024) wrapped in a code block. */
const codeField = (text: string | null): string => '```md\n' + truncate(text ?? '', 1024 - 10).replaceAll(/^```/g, '\\`\\`\\`') + '\n```';

/** The author is unknown when the message was not cached. */
const userMention = (u: { id: string } | null | undefined): string => u ? `<@${u.id}>` : 'unknown user';

export const setupLogging = ({ client, guildId, webhook, footerText, doNotCheckBot }: LogConfig): void => {
  const sendLog = async (embed: Record<string, unknown>): Promise<void> => {
    await webhook.send({ embeds: [embed] });
  };

  client.on('messageDelete', async m => {
    if (m.guildId !== guildId || (m.author?.bot && doNotCheckBot)) return;
    await sendLog({
      description: `:wastebasket: **Message sent by ${userMention(m.author)} deleted in <#${m.channelId}>.**\n${truncate(m.content ?? '', 3900)}`,
      footer: {
        text: footerText,
      },
      author: {
        name: m.author?.username ?? 'unknown user',
        icon_url: hiResAvatar(m.member?.avatarURL() ?? m.author?.avatarURL()) ?? undefined,
      },
      timestamp: new Date().toISOString(),
      color: COLORS.delete,
    });
  });

  client.on('messageUpdate', async (o, n) => {
    if (o.guildId !== guildId || o.author?.id === webhook.id || o.content === n.content || (o.author?.bot && doNotCheckBot)) return;
    await sendLog({
      description: `:pencil2: **Message sent by ${userMention(o.author)} edited in <#${o.channelId}>.**  [Jump to Message](${o.url})`,
      footer: {
        text: footerText,
      },
      author: {
        name: o.author?.username ?? 'unknown user',
        icon_url: hiResAvatar(o.member?.avatarURL() ?? o.author?.avatarURL()) ?? undefined,
      },
      timestamp: new Date().toISOString(),
      color: COLORS.edit,
      fields: [
        {
          name: "**Old**",
          value: codeField(o.content),
          inline: false,
        },
        {
          name: "**New**",
          value: codeField(n.content),
          inline: false,
        }
      ],
    });
  });

  client.on('guildMemberAdd', async m => {
    if (m.guild.id !== guildId) return;
    await sendLog({
      description: `:airplane_arriving: <@${m.user.id}> joined ${footerText}`,
      footer: {
        text: footerText,
      },
      author: {
        name: `${m.user.displayName} (${m.user.username})`,
        icon_url: hiResAvatar(m.user.avatarURL()) ?? undefined,
      },
      timestamp: new Date().toISOString(),
      color: COLORS.join,
    });
  });

  client.on('guildMemberRemove', async m => {
    if (m.guild.id !== guildId) return;
    await sendLog({
      description: `:airplane_departure: <@${m.user.id}> left ${footerText}`,
      footer: {
        text: footerText,
      },
      author: {
        name: `${m.user.displayName} (${m.user.username})`,
        icon_url: hiResAvatar(m.user.avatarURL()) ?? undefined,
      },
      timestamp: new Date().toISOString(),
      color: COLORS.leave,
    });
  });
};

export const setupAllLogging = (): void => {
  setupLogging({ client: discord, guildId: evexID, webhook: logwh, footerText: 'Evex Developers', doNotCheckBot: true });
  setupLogging({ client: fluxer, guildId: evexIDFluxer, webhook: logwhFluxer, footerText: 'Evex Developers@Fluxer.app', doNotCheckBot: false });
};
