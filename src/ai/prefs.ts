// SPDX-License-Identifier: AGPL-3.0-or-later

/// ユーザーごとのAIプロバイダ設定の永続化 (data/ai_prefs.json)。

import { JsonFile } from '../json-file.ts';
import { isProviderName, type ProviderName } from './types.ts';

const file = new JsonFile<Record<string, ProviderName>>('./data/ai_prefs.json');

const prefs = new Map<string, ProviderName>();

export const loadPrefs = async (): Promise<void> => {
  // ファイルが無い/壊れていても既定値で開始する
  for (const [k, v] of Object.entries(await file.read() ?? {})) {
    if (typeof v === 'string' && isProviderName(v)) prefs.set(k, v);
  }
};

export const getUserProvider = (userId: string): ProviderName | undefined => prefs.get(userId);
export const getAllPrefs = (): Record<string, ProviderName> => Object.fromEntries(prefs);

export const setUserProvider = async (userId: string, provider: ProviderName): Promise<void> => {
  prefs.set(userId, provider);
  await file.write(Object.fromEntries(prefs));
};
