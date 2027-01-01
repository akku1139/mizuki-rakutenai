// SPDX-License-Identifier: AGPL-3.0-or-later

/// Persisted webhook pairs for the Discord <-> Fluxer bridge.

import fs from 'node:fs/promises';

export interface WebhookLink {
  whID: string,
  whToken: string,
  targetChannelID: string,
}

export interface ThreadPairs {
  /** キー: Discord のスレッド ID、値: Fluxer のスレッド ID */
  discord: Record<string, string>,
  /** キー: Fluxer のスレッド ID、値: Discord のスレッド ID */
  fluxer: Record<string, string>,
}

const readJson = async <T>(path: string): Promise<T | undefined> => {
  try {
    return JSON.parse((await fs.readFile(path)).toString()) as T;
  } catch {
    // 初回起動時などファイルが無い場合は undefined
    return undefined;
  }
};

const readWhMap = async (path: string): Promise<Record<string, WebhookLink>> =>
  await readJson<Record<string, WebhookLink>>(path) ?? {};

export const whMapFluxer = await readWhMap('./data/fluxersync_fluxer.json');
export const whMapDiscord = await readWhMap('./data/fluxersync_discord.json');

export const saveWhMap = async (): Promise<void> => {
  await fs.writeFile('./data/fluxersync_fluxer.json', JSON.stringify(whMapFluxer));
  await fs.writeFile('./data/fluxersync_discord.json', JSON.stringify(whMapDiscord));
};

const savedThreadPairs = await readJson<Partial<ThreadPairs>>('./data/fluxersync_threads.json');
export const threadPairs: ThreadPairs = {
  discord: savedThreadPairs?.discord ?? {},
  fluxer: savedThreadPairs?.fluxer ?? {},
};

/** どちら向きかに関係なく、ペアになっているスレッド ID を引く */
export const getPairedThread = (id: string): string | undefined =>
  threadPairs.discord[id] ?? threadPairs.fluxer[id];

export const linkThreads = (discordId: string, fluxerId: string): void => {
  threadPairs.discord[discordId] = fluxerId;
  threadPairs.fluxer[fluxerId] = discordId;
};

export const unlinkThread = (id: string): void => {
  const paired = getPairedThread(id);
  delete threadPairs.discord[id];
  delete threadPairs.fluxer[id];
  if (paired !== undefined) {
    delete threadPairs.discord[paired];
    delete threadPairs.fluxer[paired];
  }
};

export const saveThreadPairs = async (): Promise<void> => {
  await fs.writeFile('./data/fluxersync_threads.json', JSON.stringify(threadPairs));
};
