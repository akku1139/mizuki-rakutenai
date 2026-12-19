// SPDX-License-Identifier: AGPL-3.0-or-later

/// LAN 向けの管理パネル (Node 組み込み http)。
///
/// bot の状態を見るだけでなく、MCP サーバーの設定・チャンネルのブラックリスト・
/// バックグラウンドジョブの発行もできる。`admin.token` を設定しない限り認証は無いので、
/// 外部には公開しないこと (docs/admin.md)。この挙動は動いている環境が前提にしているので、変えないこと。
///
/// ここは HTTP の受け口 (認証、応答、エラー)。API の一覧は routes.ts。

import fs from 'node:fs';
import http from 'node:http';
import { settings } from '../config.ts';
import { log } from '../log.ts';
import { NotFound } from './http.ts';
import { routes } from './routes.ts';

const UI = fs.readFileSync(new URL('./ui.html', import.meta.url), 'utf8');

const send = (res: http.ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void => {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
};

const json = (res: http.ServerResponse, status: number, data: unknown): void =>
  send(res, status, JSON.stringify(data), 'application/json; charset=utf-8');

const readBody = async (req: http.IncomingMessage): Promise<string> => {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
};

/** トークンが設定されているときだけ、`Authorization: Bearer <token>` を求める */
const authorized = (req: http.IncomingMessage): boolean => {
  const token = settings.admin.token();
  return !token || req.headers['authorization'] === `Bearer ${token}`;
};

const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  // 画面そのものは認証なしで返す (トークンは画面から入力する)
  if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, UI, 'text/html; charset=utf-8');
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

  const route = routes[url.pathname];
  const handler = route?.[req.method as 'GET' | 'POST' | 'DELETE'] ?? route?.ANY;
  if (handler === undefined) return json(res, 404, { error: 'not found' });

  json(res, 200, await handler({
    query: url.searchParams,
    body: async <T>() => JSON.parse(await readBody(req)) as T,
  }));
};

/** 入力の誤りも、処理中の失敗 (MCP につながらない等) も、理由を返す */
const fail = (res: http.ServerResponse, e: unknown): void => {
  if (res.headersSent) return;
  json(res, e instanceof NotFound ? 404 : 400, { error: e instanceof Error ? e.message : String(e) });
};

/** 管理パネルの HTTP サーバー (待ち受けは始めない) */
export const createAdminServer = (): http.Server =>
  http.createServer((req, res) => void handle(req, res).catch(e => fail(res, e)));

export const setupAdmin = (): void => {
  const port = settings.admin.port();
  createAdminServer().listen(port, () => {
    log(`admin panel listening on http://0.0.0.0:${port}/`);
  });
};
