// SPDX-License-Identifier: AGPL-3.0-or-later

/// Entry point: wires up every feature and logs in to Discord + Fluxer.

import process from 'node:process';
import { discord, fluxer } from './src/clients.ts';
import { settings } from './src/config.ts';
import { error, info } from './src/log.ts';
import { setupAdmin } from './src/admin/mod.ts';
import { setupAI } from './src/ai/mod.ts';
import { setupAnka } from './src/anka.ts';
import { setupFluxSync } from './src/fluxsync/mod.ts';
import { setupAllLogging } from './src/logging/mod.ts';
import { setupMiq } from './src/miq.ts';

process.on('unhandledRejection', (reason, promise) => {
  error('unhandledRejection', reason, promise);
});

discord.on('error', err => {
  error(err.stack ?? err.name + '\n' + err.message);
});

discord.on('clientReady', readyClient => {
  info(`Logged in as ${readyClient.user.tag}!`);
});

fluxer.on('clientReady', readyClient => {
  info(`Logged in to fluxer as ${readyClient.user.tag}!`);
});

setupAI();
setupFluxSync();
setupAllLogging();
setupAnka();
setupMiq();
setupAdmin();

discord.login(settings.discord.token());
fluxer.login(settings.fluxer.token());
