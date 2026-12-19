// SPDX-License-Identifier: AGPL-3.0-or-later

// 管理パネルの API と、そこから設定する MCP サーバー・ブラックリスト・ジョブ。
// MCP サーバーは、最小限の JSON-RPC を話す HTTP サーバーで代用する。

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// 設定と記憶は ./data に書かれるので、作業用のディレクトリで動かす
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mizuki-admin-'));
process.chdir(dir);
await fs.mkdir('data');
process.env['AI_PROVIDER'] = 'openai';
process.env['OPENAI_API_KEY'] = 'test-key';

const { createAdminServer } = await import('../src/admin/mod.ts');
const { allTools, executeTool } = await import('../src/ai/tools/mod.ts');
const { discord } = await import('../src/clients.ts');
const { config } = await import('../src/config.ts');
const { getJob, whenIdle } = await import('../src/jobs/mod.ts');
const { loadMemory } = await import('../src/memory/store.ts');

const listen = (server: http.Server): Promise<string> => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
});

/** echo ツールを 1 つだけ持つ MCP サーバー (Streamable HTTP、応答は JSON) */
const fakeMcpServer = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body) as { id?: number, method: string, params?: { protocolVersion?: string, arguments?: { text?: string } } };
  if (message.id === undefined) { res.writeHead(202).end(); return; }
  const results: Record<string, unknown> = {
    initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
    'tools/list': { tools: [{ name: 'echo', description: '受け取った文字を返す', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] },
    'tools/call': { content: [{ type: 'text', text: `echo: ${message.params?.arguments?.text}` }] },
  };
  const result = results[message.method];
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined
    ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }
    : { jsonrpc: '2.0', id: message.id, result }));
});

const admin = createAdminServer();
const adminUrl = await listen(admin);
const mcpUrl = await listen(fakeMcpServer);

after(async () => {
  admin.close();
  fakeMcpServer.close();
  fakeMcpServer.closeAllConnections();
  await fs.rm(dir, { recursive: true, force: true });
});

const api = async (method: string, pathname: string, body?: unknown): Promise<{ status: number, json: any }> => {
  const res = await fetch(adminUrl + pathname, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json() };
};

test('画面は HTML で返り、知らないパスと知らないジョブは 404', async () => {
  const page = await fetch(adminUrl + '/');
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await page.text(), /管理パネル/);
  assert.equal((await api('GET', '/api/nope')).status, 404);
  assert.deepEqual(await api('GET', '/api/jobs?id=job-none'), { status: 404, json: { error: 'no such job' } });
  assert.equal((await api('GET', '/api/status')).status, 200);
});

test('トークンを設定すると、API は Bearer トークンを求める (画面は開ける)', async () => {
  config.admin = { token: 'secret' };
  try {
    assert.equal((await api('GET', '/api/status')).status, 401);
    assert.equal((await fetch(adminUrl + '/')).status, 200);
    const allowed = await fetch(adminUrl + '/api/status', { headers: { authorization: 'Bearer secret' } });
    assert.equal(allowed.status, 200);
  } finally {
    delete config.admin;
  }
});

test('MCP サーバーを登録するとつながり、そのツールをモデルから呼べる', async () => {
  assert.deepEqual(await api('POST', '/api/mcp', { name: 'fake', url: mcpUrl }), { status: 200, json: { ok: true } });

  const { json: servers } = await api('GET', '/api/mcp');
  assert.equal(servers.length, 1);
  assert.deepEqual({ name: servers[0].name, status: servers[0].status, toolCount: servers[0].toolCount }, { name: 'fake', status: 'connected', toolCount: 1 });
  // 設定はファイルに保存される
  assert.deepEqual(JSON.parse(await fs.readFile('data/config.json', 'utf8')).mcpServers, [{ name: 'fake', url: mcpUrl }]);

  assert.ok('mcp__fake__echo' in allTools());
  assert.deepEqual(await executeTool('mcp__fake__echo', { text: 'やあ' }), [true, 'echo: やあ']);

  assert.equal((await api('DELETE', '/api/mcp?name=fake')).status, 200);
  assert.ok(!('mcp__fake__echo' in allTools()));
  assert.deepEqual(await executeTool('mcp__fake__echo', {}), [false, { error: 'function: mcp__fake__echo は存在しません' }]);
});

test('つながらない MCP サーバーも設定は残り、状態に理由が出る', async () => {
  assert.equal((await api('POST', '/api/mcp', { name: 'down', url: 'http://127.0.0.1:1/mcp' })).status, 200);
  const { json: servers } = await api('GET', '/api/mcp');
  const down = servers.find((s: { name: string }) => s.name === 'down');
  assert.equal(down.status, 'error');
  assert.equal(typeof down.lastError, 'string');
  assert.deepEqual(await api('POST', '/api/mcp/connect', { name: 'unknown' }), { status: 400, json: { error: 'no such MCP server: unknown' } });
  await api('DELETE', '/api/mcp?name=down');
});

test('ブラックリストは切り替えられ、JSON でない本文は 400', async () => {
  await api('POST', '/api/blacklist', { channelId: '123', blacklisted: true });
  assert.deepEqual(config.blacklistedChannels, ['123']);
  await api('POST', '/api/blacklist', { channelId: '123', blacklisted: false });
  assert.deepEqual(config.blacklistedChannels, []);
  const bad = await fetch(adminUrl + '/api/blacklist', { method: 'POST', body: '{broken' });
  assert.equal(bad.status, 400);
});

test('index ジョブは、メッセージが無くても対象チャンネルのサーバーに記憶を保存できる', async t => {
  const channel = {
    isTextBased: () => true,
    name: 'general',
    guild: { id: 'guild-jobs', name: 'Guild' },
    messages: { fetch: async () => new Map() },
  };
  t.mock.method(discord.channels, 'fetch', async () => channel);
  const sse = (delta: object) => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  let round = 0;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).startsWith(adminUrl)) return realFetch(url, init);
    if (!String(url).endsWith('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
    return ++round === 1
      ? sse({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'memory', arguments: JSON.stringify({ action: 'remember', text: 'たこは Rust 派', subject: 'u1' }) } }] })
      : sse({ content: '- たこは Rust 派' });
  });

  const { json: job } = await api('POST', '/api/jobs', { type: 'index', channelId: '42', provider: 'openai' });
  await whenIdle();
  assert.equal(getJob(job.id)!.status, 'done');
  const { facts } = await loadMemory('guild-jobs');
  assert.deepEqual(facts.map(f => [f.scope, f.subject, f.text]), [['user', 'u1', 'たこは Rust 派']]);
});
