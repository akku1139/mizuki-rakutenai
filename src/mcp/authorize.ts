// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP サーバーの OAuth の認可 (管理パネルの「認証」)。

import { connectMcp } from './client.ts';
import { FLOW_TIMEOUT_MS, listenForCallback } from './oauth-callback.ts';
import { ServerAuth } from './oauth.ts';
import { auths, messageOf, serverNamed, setConnection, store } from './state.ts';
import type { McpConnection, PendingAuthError } from './types.ts';

/** 進行中の OAuth フローの、コールバック待ちを閉じる関数 */
const flows = new Map<string, () => Promise<void>>();

/**
 * OAuth の認可を始める。ブラウザで開く URL を返す (認可が要らずにつながったら空文字)。
 *
 * ループバックでコールバックを待ち受け、認可コードが届いたら裏でつなぎ直す。
 * 結果は `getMcpStatus` の状態 (connected / error) に出る。
 */
export const startMcpOAuth = async (name: string): Promise<{ url: string }> => {
  const server = serverNamed(name);
  if (!server.cfg.url) throw new Error('OAuth needs an http(s) url; a stdio server has no authorizer');
  await flows.get(name)?.().catch(() => {});

  const loop = await listenForCallback();
  const auth = new ServerAuth(name, loop.redirectUrl, (s, data) => store.set(s, data));
  auth.hydrate(await store.get(name));
  auths.set(name, auth);
  flows.set(name, loop.close);
  const endFlow = async (): Promise<void> => {
    await loop.close().catch(() => {});
    flows.delete(name);
  };

  server.oauthRequired = true;
  let pending: McpConnection | undefined;
  try {
    // 保存済みのトークンでつながるなら、認可は要らない
    const conn = await connectMcp(server.cfg, auth);
    setConnection(server, conn, await conn.tools());
    server.status = 'connected';
    server.oauthRequired = false;
    await endFlow();
    return { url: '' };
  } catch (err) {
    pending = (err as Partial<PendingAuthError>).connection;
    const url = auth.pendingUrl();
    if (url === undefined) {
      auth.abandon();
      await endFlow();
      throw new Error(`could not start the authorization flow: ${messageOf(err)}`);
    }
    server.status = 'authorizing';
    // ブラウザでの認可が終わるのを裏で待つ
    void (async () => {
      try {
        const { code, iss } = await loop.wait(FLOW_TIMEOUT_MS);
        if (pending === undefined) throw new Error('the authorization flow lost its connection');
        const live = await pending.finishAuth(code, iss ?? auth.expectedIssuer());
        await pending.close().catch(() => {});
        setConnection(server, live, await live.tools());
        server.status = 'connected';
        server.oauthRequired = false;
        server.lastError = undefined;
      } catch (e) {
        auth.abandon();
        if (server.status === 'authorizing') server.status = 'error';
        server.lastError = messageOf(e);
      } finally {
        await endFlow();
      }
    })();
    return { url };
  }
};
