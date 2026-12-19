// SPDX-License-Identifier: AGPL-3.0-or-later

/// 管理パネルの API の一覧 (パス → ハンドラ)。API を足すときは、ここに 1 行足す。
/// 認証と、エラーを HTTP の応答にする処理は mod.ts。

import { getAllPrefs } from '../ai/prefs.ts';
import { getAIStatus } from '../ai/sessions.ts';
import { getAnkas } from '../anka.ts';
import { discord, fluxer } from '../clients.ts';
import { getSyncPairs } from '../fluxsync/mod.ts';
import { cancelJob, clearFinishedJobs, enqueueJob, getJob, jobSummary, listJobs } from '../jobs/mod.ts';
import type { JobRequest } from '../jobs/types.ts';
import { getLogEntries } from '../log.ts';
import { startMcpOAuth } from '../mcp/authorize.ts';
import { connectMcpServer } from '../mcp/registry.ts';
import { listChannels, setBlacklist } from './channels.ts';
import { NotFound, type Routes } from './http.ts';
import { listMcpServers, removeMcpServer, upsertMcpServer } from './mcp.ts';

export const routes: Routes = {
  '/api/status': { ANY: () => ({ ...getAIStatus(), ankas: getAnkas() }) },
  '/api/sync': { ANY: () => getSyncPairs() },
  '/api/ai-prefs': { ANY: () => getAllPrefs() },
  '/api/logs': { ANY: () => getLogEntries() },
  '/api/mcp': {
    GET: listMcpServers,
    POST: upsertMcpServer,
    DELETE: removeMcpServer,
  },
  '/api/mcp/oauth': {
    POST: async request => startMcpOAuth((await request.body<{ name: string }>()).name),
  },
  '/api/mcp/connect': {
    POST: async request => {
      await connectMcpServer((await request.body<{ name: string }>()).name);
      return { ok: true };
    },
  },
  '/api/channels': {
    GET: async () => [...await listChannels(discord, 'discord'), ...await listChannels(fluxer, 'fluxer')],
  },
  '/api/blacklist': { POST: setBlacklist },
  '/api/jobs': {
    GET: ({ query }) => {
      const id = query.get('id');
      if (id === null) return { ...jobSummary(), jobs: listJobs() };
      const job = getJob(id);
      if (job === undefined) throw new NotFound('no such job');
      return job;
    },
    POST: async request => enqueueJob(await request.body<JobRequest>()),
  },
  '/api/jobs/cancel': {
    POST: async request => {
      const { id } = await request.body<{ id?: unknown }>();
      if (typeof id !== 'string') throw new Error('id required');
      return { ok: cancelJob(id) };
    },
  },
  '/api/jobs/clear': { POST: () => ({ removed: clearFinishedJobs() }) },
};
