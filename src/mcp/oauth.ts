// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP SDK に渡す OAuth プロバイダ (teapot の実装を移植)。
///
/// クライアント登録・トークン・PKCE の verifier を持ち、変わるたびに保存する。
/// - 認可コードの待ち受けは oauth-callback.ts
/// - 保存先は auth-store.ts
/// - 認可の流れ (どの順で呼ぶか) は authorize.ts

import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { StoredAuth } from './auth-store.ts';

const isLoopback = (host: string): boolean => host === '127.0.0.1' || host === '::1' || host === 'localhost';

export class ServerAuth implements OAuthClientProvider {
  readonly server: string;
  readonly redirectUrl: string;
  readonly #persist: (server: string, data: StoredAuth) => Promise<void>;
  #stored: StoredAuth = {};
  /** 認可のために開いてもらう URL (認可待ちの間だけ) */
  #authorizeUrl: string | undefined;

  constructor(
    server: string,
    redirectUrl: string,
    persist: (server: string, data: StoredAuth) => Promise<void>,
  ) {
    this.server = server;
    this.redirectUrl = redirectUrl;
    this.#persist = persist;
  }

  /** 保存してあった認可情報を読み込む */
  hydrate(data: StoredAuth | undefined): void {
    if (data !== undefined) this.#stored = { ...data };
  }

  #save(): Promise<void> {
    return this.#persist(this.server, this.#stored);
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'mizuki',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  /**
   * 登録時の redirect_uri が、今のものと同じとみなせるか。
   * ループバックは待ち受けるたびにポートが変わるので、ホストがループバック同士ならポートは見ない。
   */
  #redirectMatches(recorded: string): boolean {
    if (recorded === this.redirectUrl) return true;
    try {
      const a = new URL(recorded);
      const b = new URL(this.redirectUrl);
      if (!isLoopback(a.hostname) || !isLoopback(b.hostname)) return false;
      return a.protocol === b.protocol && a.pathname === b.pathname;
    } catch {
      return false;
    }
  }

  /** 登録済みのクライアントが、今の redirect_uri では使えないか (登録に redirect_uri が無ければ使える) */
  #registrationIsStale(): boolean {
    const uris = (this.#stored.clientInformation as { redirect_uris?: unknown } | undefined)?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0) return false;
    return !uris.some(u => this.#redirectMatches(String(u)));
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    if (!this.#stored.clientId) return undefined;
    const stored = this.#stored.clientInformation as StoredOAuthClientInformation | undefined;
    if (stored) return this.#registrationIsStale() ? undefined : stored;
    return {
      client_id: this.#stored.clientId,
      ...(this.#stored.clientSecret ? { client_secret: this.#stored.clientSecret } : {}),
    } as StoredOAuthClientInformation;
  }

  async saveClientInformation(info: StoredOAuthClientInformation): Promise<void> {
    const { client_id: clientId, client_secret: clientSecret } = info as { client_id?: unknown, client_secret?: unknown };
    const previous = this.#stored.clientId;
    if (typeof clientId === 'string') this.#stored.clientId = clientId;
    if (typeof clientSecret === 'string') this.#stored.clientSecret = clientSecret;
    // クライアントが変わったら、前のクライアントのトークンは使えない
    if (previous && typeof clientId === 'string' && clientId !== previous) {
      this.#stored.accessToken = undefined;
      this.#stored.refreshToken = undefined;
      this.#stored.expiresAt = undefined;
    }
    this.#stored.clientInformation = info as Record<string, unknown>;
    await this.#save();
  }

  tokens(): StoredOAuthTokens | undefined {
    if (!this.#stored.accessToken || this.#registrationIsStale()) return undefined;
    return {
      access_token: this.#stored.accessToken,
      token_type: 'Bearer',
      ...(this.#stored.refreshToken ? { refresh_token: this.#stored.refreshToken } : {}),
      ...(this.#stored.expiresAt ? { expires_in: Math.max(0, Math.round((this.#stored.expiresAt - Date.now()) / 1000)) } : {}),
      ...(this.#stored.scope ? { scope: this.#stored.scope } : {}),
    } as StoredOAuthTokens;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    this.#stored.accessToken = tokens.access_token;
    if (tokens.refresh_token) this.#stored.refreshToken = tokens.refresh_token;
    if (typeof tokens.expires_in === 'number' && tokens.expires_in > 0) {
      this.#stored.expiresAt = Date.now() + tokens.expires_in * 1000;
    }
    if (typeof tokens.scope === 'string') this.#stored.scope = tokens.scope;
    this.#authorizeUrl = undefined;
    await this.#save();
  }

  redirectToAuthorization(url: URL): void {
    this.#authorizeUrl = url.toString();
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    this.#stored.codeVerifier = verifier;
    await this.#save();
  }

  codeVerifier(): string {
    const verifier = this.#stored.codeVerifier;
    if (!verifier) throw new Error('no PKCE verifier — the authorization flow did not start here');
    return verifier;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#stored.discoveryState;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    if (!state || typeof state !== 'object') return;
    this.#stored.discoveryState = state;
    await this.#save();
  }

  /** 認可サーバーの issuer (コールバックに iss が無いときの照合用) */
  expectedIssuer(): string | undefined {
    const meta = this.#stored.discoveryState?.authorizationServerMetadata as { issuer?: unknown } | undefined;
    if (typeof meta?.issuer === 'string' && meta.issuer) return meta.issuer;
    const url = this.#stored.discoveryState?.authorizationServerUrl;
    return typeof url === 'string' && url ? url : undefined;
  }

  /** 認可待ちなら、開いてもらう URL */
  pendingUrl(): string | undefined {
    return this.#authorizeUrl;
  }

  /** 認可が失敗したので、待つのをやめる */
  abandon(): void {
    this.#authorizeUrl = undefined;
  }
}
