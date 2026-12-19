// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP の認可情報の保存先 (`data/mcp-oauth.json`)。

import type { OAuthDiscoveryState } from '@modelcontextprotocol/client';
import path from 'node:path';
import { JsonFile } from '../json-file.ts';

/** サーバーごとに保存する認可情報 */
export interface StoredAuth {
  clientId?: string,
  clientSecret?: string,
  clientInformation?: Record<string, unknown>,
  refreshToken?: string,
  accessToken?: string,
  expiresAt?: number,
  codeVerifier?: string,
  scope?: string,
  discoveryState?: OAuthDiscoveryState,
}

/** 認可情報をサーバー名ごとに 1 つのファイルへ保存する */
export class McpAuthStore {
  readonly #file: JsonFile<Record<string, StoredAuth>>;
  #cache: Record<string, StoredAuth> | undefined;

  constructor(dir: string) {
    // トークンが入るので、持ち主だけが読めるように作る
    this.#file = new JsonFile(path.join(dir, 'mcp-oauth.json'), { pretty: true, mode: 0o600 });
  }

  async #load(): Promise<Record<string, StoredAuth>> {
    if (this.#cache !== undefined) return this.#cache;
    const loaded: Record<string, StoredAuth> = {};
    // ファイルが無い / 壊れているときは空から始める
    for (const [name, value] of Object.entries(await this.#file.read() ?? {})) {
      if (value && typeof value === 'object') loaded[name] = value as StoredAuth;
    }
    this.#cache = loaded;
    return loaded;
  }

  async get(server: string): Promise<StoredAuth | undefined> {
    return (await this.#load())[server];
  }

  async set(server: string, data: StoredAuth): Promise<void> {
    const all = await this.#load();
    all[server] = data;
    try {
      await this.#file.write(all);
    } catch {
      // 保存できなくても接続は続ける (次の起動で認可し直しになる)
    }
  }
}
