// SPDX-License-Identifier: AGPL-3.0-or-later

/// The two bot clients (Discord / Fluxer) shared by every feature.

import { Client, GatewayIntentBits } from 'discord.js';
import { settings } from './config.ts';

/** Bot user IDs, used for mention detection and the AI system prompt. */
export const DISCORD_USER_ID = settings.discord.botUserId();
export const FLUXER_USER_ID = settings.fluxer.botUserId();

const intents = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildExpressions,
  GatewayIntentBits.GuildMessageReactions,
];

/** Main bot on Discord. */
export const discord = new Client({ intents });

/** Fluxer speaks the Discord API, so the same client works with another endpoint. */
export const fluxerRest = {
  api: settings.fluxer.apiBase(),
  version: '1',
  cdn: settings.fluxer.cdnBase(),
};

/** Bot on Fluxer (Discord-compatible API). */
export const fluxer = new Client({
  intents,
  rest: fluxerRest,
  ws: {
    version: 1,
  },
});

/** Both clients, for features that run on either platform. */
export const clients = [discord, fluxer] as const;
