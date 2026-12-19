// SPDX-License-Identifier: AGPL-3.0-or-later

/// Posts message/member events to log webhooks (Discord and Fluxer).

import { WebhookClient, type APIEmbed, type Client } from 'discord.js';
import { discord, fluxer, fluxerRest } from '../clients.ts';
import { settings } from '../config.ts';
import { error, warn } from '../log.ts';

interface LogConfig {
  client: Client,
  guildId: string,
  webhook: WebhookClient,
  footerText: string,
  /** true ならボットの発言の削除・編集は記録しない */
  ignoreBots: boolean,
}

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

/** メッセージの投稿者 (キャッシュに無いと分からない) */
interface Author {
  author: { id: string, username: string, bot: boolean, avatarURL(): string | null } | null,
  member: { avatarURL(): string | null } | null,
}

export const setupLogging = ({ client, guildId, webhook, footerText, ignoreBots }: LogConfig): void => {
  /** ログを 1 件送る。送れなくても bot は止めない */
  const sendLog = (embed: APIEmbed): void => {
    void webhook.send({
      embeds: [{ ...embed, footer: { text: footerText }, timestamp: new Date().toISOString() }],
    }).catch(e => error('logging: failed to send a log:', e));
  };

  const authorOf = ({ author, member }: Author): APIEmbed['author'] => ({
    name: author?.username ?? 'unknown user',
    icon_url: member?.avatarURL() ?? author?.avatarURL() ?? undefined,
  });

  const skipped = (m: { guildId: string | null, author: { bot: boolean } | null }): boolean =>
    m.guildId !== guildId || (m.author?.bot === true && ignoreBots);

  client.on('messageDelete', m => {
    if (skipped(m)) return;
    sendLog({
      description: `:wastebasket: **Message sent by ${userMention(m.author)} deleted in <#${m.channelId}>.**\n${truncate(m.content ?? '', 3900)}`,
      author: authorOf(m),
      color: COLORS.delete,
    });
  });

  client.on('messageUpdate', (o, n) => {
    // webhook 自身の投稿と、本文が変わっていない更新 (embed の展開など) は記録しない
    if (skipped(o) || o.author?.id === webhook.id || o.content === n.content) return;
    sendLog({
      description: `:pencil2: **Message sent by ${userMention(o.author)} edited in <#${o.channelId}>.**  [Jump to Message](${o.url})`,
      author: authorOf(o),
      color: COLORS.edit,
      fields: [
        { name: '**Old**', value: codeField(o.content), inline: false },
        { name: '**New**', value: codeField(n.content), inline: false },
      ],
    });
  });

  const memberLog = (event: 'guildMemberAdd' | 'guildMemberRemove', text: (userId: string) => string, color: number): void => {
    client.on(event, m => {
      if (m.guild.id !== guildId) return;
      sendLog({
        description: text(m.user.id),
        author: {
          name: `${m.user.displayName} (${m.user.username})`,
          icon_url: m.user.avatarURL() ?? undefined,
        },
        color,
      });
    });
  };
  memberLog('guildMemberAdd', id => `:airplane_arriving: <@${id}> joined ${footerText}`, COLORS.join);
  memberLog('guildMemberRemove', id => `:airplane_departure: <@${id}> left ${footerText}`, COLORS.leave);
};

export const setupAllLogging = (): void => {
  // webhook が設定されていないプラットフォームは、ログを出さずに動かす
  const discordUrl = settings.discord.logWebhookUrl();
  if (discordUrl) {
    setupLogging({
      client: discord,
      guildId: settings.discord.guildId(),
      webhook: new WebhookClient({ url: discordUrl }),
      footerText: 'Evex Developers',
      ignoreBots: true,
    });
  } else {
    warn('logging: Discord のログ用 webhook が設定されていません (DISCORD_LOG_WEBHOOK)');
  }

  const id = settings.fluxer.logWebhookId();
  const token = settings.fluxer.logWebhookToken();
  if (id && token) {
    setupLogging({
      client: fluxer,
      guildId: settings.fluxer.guildId(),
      webhook: new WebhookClient({ id, token }, { rest: fluxerRest }),
      footerText: 'Evex Developers@Fluxer.app',
      ignoreBots: false,
    });
  } else {
    warn('logging: Fluxer のログ用 webhook が設定されていません (FLUXER_LOG_WEBHOOK_ID / FLUXER_LOG_WEBHOOK_TOKEN)');
  }
};
