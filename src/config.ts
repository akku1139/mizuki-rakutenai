// SPDX-License-Identifier: AGPL-3.0-or-later

/// 設定の読み出し。
///
/// 値は「`data/config.json` > 環境変数 > 既定値」の順で決まる。この順番と環境変数の名前は
/// `settings` にまとめてあるので、各機能は `settings` だけを見る。
/// 管理パネルが書き換える値 (`mcpServers` / `blacklistedChannels`) は `config` を直接読み書きする。

import fs from 'node:fs';
import process from 'node:process';

export interface OpenAIProfile {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  /** コンテキストウィンドウ (トークン)。auto-compact の予算はこの 75% */
  contextWindowTokens?: number;
}

export interface McpServerConfig {
  name: string;
  description?: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  headers?: Record<string, string>;
  transport?: 'http' | 'sse' | 'stdio';
  enabled?: boolean;
  timeoutMs?: number;
}

export interface Config {
  mcpServers?: McpServerConfig[];
  blacklistedChannels?: string[];
  discord?: {
    token?: string;
    logWebhookUrl?: string;
    botUserId?: string;
    guildId?: string;
  };
  fluxer?: {
    token?: string;
    logWebhookId?: string;
    logWebhookToken?: string;
    botUserId?: string;
    guildId?: string;
    apiBase?: string;
    cdnBase?: string;
  };
  ai?: {
    defaultProvider?: string;
    openaiProfiles?: Record<string, OpenAIProfile>;
    activeOpenaiProfile?: string | null;
    /** コンテキストウィンドウ (トークン)。auto-compact の予算はこの 75%。未設定なら 128k */
    contextWindowTokens?: number;
    readabilityEndpoint?: string | null;
    searchEndpoint?: string | null;
  };
  miq?: {
    token?: string | null;
    baseUrl?: string;
  };
  fluxsync?: {
    setupAllowedUserId?: string;
  };
  purge?: {
    allowedRoleId?: string;
  };
  admin?: {
    port?: number;
    token?: string;
    /** バックグラウンドジョブを同時に走らせる本数 (既定 1。増やすと記憶の書き込みが競合しうる) */
    jobConcurrency?: number;
  };
}

const CONFIG_PATH = './data/config.json';

const readConfig = (): Config => {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;
  } catch {
    // ファイルが無い / 壊れているときは、環境変数と既定値だけで動かす
    return {};
  }
};

export const config: Config = readConfig();

export const saveConfig = (): void => {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
};

const env = (name: string): string | undefined => process.env[name];

/**
 * 設定ファイルで `null` と書かれた値は「明示的に無効」として扱い、環境変数に落とさない
 * (`readabilityEndpoint` / `searchEndpoint` の型が `null` を許しているのはこのため)。
 */
const orEnv = (value: string | null | undefined, name: string): string | null | undefined =>
  (value === undefined ? env(name) : value);

/** 設定 > 環境変数 > 既定値 で決めた値。読むたびに評価する */
export const settings = {
  discord: {
    token: (): string | undefined => config.discord?.token ?? env('DISCORD_TOKEN'),
    botUserId: (): string => config.discord?.botUserId ?? env('DISCORD_USER_ID') ?? '1379433738143924284',
    guildId: (): string => config.discord?.guildId ?? '1255359848644608035',
    logWebhookUrl: (): string | undefined => config.discord?.logWebhookUrl ?? env('DISCORD_LOG_WEBHOOK'),
  },
  fluxer: {
    token: (): string | undefined => config.fluxer?.token ?? env('FLUXER_TOKEN'),
    botUserId: (): string => config.fluxer?.botUserId ?? env('FLUXER_USER_ID') ?? '1493977173863738082',
    guildId: (): string => config.fluxer?.guildId ?? '1493971310876907609',
    // do not add / at the last
    apiBase: (): string => config.fluxer?.apiBase ?? 'https://api.fluxer.app',
    cdnBase: (): string => config.fluxer?.cdnBase ?? 'https://fluxerusercontent.com',
    logWebhookId: (): string | undefined => config.fluxer?.logWebhookId ?? env('FLUXER_LOG_WEBHOOK_ID'),
    logWebhookToken: (): string | undefined => config.fluxer?.logWebhookToken ?? env('FLUXER_LOG_WEBHOOK_TOKEN'),
  },
  ai: {
    /** 検証前の値。プロバイダ名として正しいかは `src/ai/types.ts` の `defaultProvider` が見る */
    defaultProvider: (): string => config.ai?.defaultProvider ?? env('AI_PROVIDER') ?? 'rakutenai',
    /**
     * openai プロバイダの接続先。選択中のプロファイル (`activeOpenaiProfile`) >
     * `openai` という名前のプロファイル > 環境変数 > 既定値。
     */
    openai: (): Required<Pick<OpenAIProfile, 'baseUrl' | 'apiKey' | 'model'>> & Pick<OpenAIProfile, 'contextWindowTokens'> => {
      const profiles = config.ai?.openaiProfiles ?? {};
      const active = config.ai?.activeOpenaiProfile;
      const selected = (active ? profiles[active] : undefined) ?? {};
      const base = profiles['openai'] ?? {};
      const contextWindowTokens = selected.contextWindowTokens ?? config.ai?.contextWindowTokens;
      return {
        baseUrl: selected.baseUrl ?? base.baseUrl ?? env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
        apiKey: selected.apiKey ?? base.apiKey ?? env('OPENAI_API_KEY') ?? '',
        model: selected.model ?? base.model ?? env('OPENAI_MODEL') ?? 'gpt-4o-mini',
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      };
    },
    /** 空なら read_web ツールは無効 */
    readabilityEndpoint: (): string => orEnv(config.ai?.readabilityEndpoint, 'READABILITY_ENDPOINT') ?? '',
    /** 空なら search_web ツールは無効 */
    searchEndpoint: (): string => orEnv(config.ai?.searchEndpoint, 'SEARCH_ENDPOINT') ?? '',
  },
  miq: {
    token: (): string | undefined => config.miq?.token ?? env('OPENMIQ_TOKEN'),
    baseUrl: (): string => config.miq?.baseUrl ?? 'https://miq.otnc.dev',
  },
  fluxsync: {
    /** `=syncsetup` を実行できる Fluxer のユーザー */
    setupAllowedUserId: (): string => config.fluxsync?.setupAllowedUserId ?? '1493964990916384451',
  },
  admin: {
    port: (): number => config.admin?.port ?? 8080,
    /** 未設定なら認証なしで通す */
    token: (): string | undefined => config.admin?.token,
    jobConcurrency: (): number => {
      const n = Number(config.admin?.jobConcurrency ?? 1);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
    },
  },
};

/** ネストしたキーを取り出す。無ければ fallback (書き換えが済むまでの互換用) */
export const get = (obj: Config, path: string, fallback?: any): any => {
  const parts = path.split('.');
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return fallback;
    cur = cur[p];
  }
  return cur === undefined ? fallback : cur;
};
