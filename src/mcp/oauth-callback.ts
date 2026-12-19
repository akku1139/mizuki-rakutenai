// SPDX-License-Identifier: AGPL-3.0-or-later

/// OAuth の認可コードを受け取るための、ループバックの待ち受け。

import { createServer } from 'node:http';

/** ブラウザでの認可を待つ時間 */
export const FLOW_TIMEOUT_MS = 5 * 60_000;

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
