// SPDX-License-Identifier: AGPL-3.0-or-later

/// Persisted webhook pairs for the Discord <-> Fluxer bridge.

import { JsonFile } from '../json-file.ts';

export interface WebhookLink {
  whID: string,
  whToken: string,
  targetChannelID: string,
}

type WebhookMap = Record<string, WebhookLink>;

const fluxerFile = new JsonFile<WebhookMap>('./data/fluxersync_fluxer.json');
const discordFile = new JsonFile<WebhookMap>('./data/fluxersync_discord.json');

// 初回起動時などファイルが無い場合は空のマップから始める
export const whMapFluxer = (await fluxerFile.read() ?? {}) as WebhookMap;
export const whMapDiscord = (await discordFile.read() ?? {}) as WebhookMap;

export const saveWhMap = async (): Promise<void> => {
  await fluxerFile.write(whMapFluxer);
  await discordFile.write(whMapDiscord);
};
