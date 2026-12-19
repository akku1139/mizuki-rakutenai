// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーの OAuth (teapot の実装を移植)。
///
/// - `ServerAuth`: MCP SDK に渡す OAuth プロバイダ。クライアント登録・トークン・PKCE の
///   verifier を持ち、変わるたびに保存する
/// - `listenForCallback`: 認可コードを受け取るための、ループバックの待ち受け
/// - `McpAuthStore`: 認可情報の保存先 (`data/mcp-oauth.json`)

import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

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

/** ブラウザでの認可を待つ時間 */
export const FLOW_TIMEOUT_MS = 5 * 60_000;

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

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const page = (title: string, body: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font:15px system-ui;margin:12vh auto;max-width:34rem;text-align:center;color:#222}
h1{font-size:1.1rem}p{color:#555}</style>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>
<p>You can close this tab and return to mizuki.</p>`;

export interface CallbackListener {
  /** 認可サーバーに登録する redirect_uri */
  redirectUrl: string,
  /** 認可コードが届くのを待つ */
  wait(timeoutMs: number): Promise<{ code: string, iss?: string }>,
  close(): Promise<void>,
}

/** 空いているループバックのポートで、OAuth のコールバックを 1 回だけ待ち受ける */
export const listenForCallback = (): Promise<CallbackListener> => new Promise((resolve, reject) => {
  const server = createServer();
  const result = Promise.withResolvers<{ code: string, iss?: string }>();
  // 待つ前に失敗しても、未処理の reject にしない
  result.promise.catch(() => {});
  let received = false;

  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const code = url.searchParams.get('code');
    const failure = url.searchParams.get('error');
    if (failure) {
      const description = url.searchParams.get('error_description') ?? failure;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('authorization failed', description));
      result.reject(new Error(`authorization was refused: ${description}`));
      return;
    }
    if (!code) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not the oauth callback');
      return;
    }
    if (received) {
      res.writeHead(409, { 'content-type': 'text/plain' }).end('already received');
      return;
    }
    received = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('authorized', 'you can close this tab'));
    const iss = url.searchParams.get('iss') ?? undefined;
    result.resolve({ code, ...(iss ? { iss } : {}) });
  });
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      reject(new Error('could not determine the loopback port'));
      return;
    }
    resolve({
      redirectUrl: `http://127.0.0.1:${address.port}/callback`,
      wait: timeoutMs => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('the authorization page was not completed in time')), timeoutMs);
        result.promise.then(res, rej).finally(() => clearTimeout(timer));
      }),
      close: () => new Promise<void>(done => server.close(() => done())),
    });
  });
});

/** 認可情報をサーバー名ごとに 1 つのファイルへ保存する */
export class McpAuthStore {
  readonly #file: string;
  #cache: Record<string, StoredAuth> | undefined;

  constructor(dir: string) {
    this.#file = path.join(dir, 'mcp-oauth.json');
  }

  async #load(): Promise<Record<string, StoredAuth>> {
    if (this.#cache !== undefined) return this.#cache;
    const loaded: Record<string, StoredAuth> = {};
    try {
      const raw = JSON.parse(await readFile(this.#file, 'utf8')) as Record<string, unknown>;
      for (const [name, value] of Object.entries(raw ?? {})) {
        if (value && typeof value === 'object') loaded[name] = value as StoredAuth;
      }
    } catch {
      // ファイルが無い / 壊れているときは空から始める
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
      await mkdir(path.dirname(this.#file), { recursive: true });
      await writeFile(this.#file, JSON.stringify(all, null, 2), { mode: 0o600 });
    } catch {
      // 保存できなくても接続は続ける (次の起動で認可し直しになる)
    }
  }
}
