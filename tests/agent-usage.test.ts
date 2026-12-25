// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAgent } from '../src/ai/agent.ts';
import type { AIEvent, ChatContents, ChatSession } from '../src/ai/types.ts';

/** 渡したイベントをそのまま流すだけの偽セッション */
const fakeSession = (events: AIEvent[]): ChatSession => ({
  label: 'fake',
  id: 'fake-id',
  uploadFile: async () => ({
    fileId: 'f',
    fileUrl: 'u',
    fileName: 'n',
    isImage: false,
  }),
  async *sendMessage(): AsyncGenerator<AIEvent> {
    for (const event of events) yield event;
  },
});

const textContents: ChatContents = [{ type: 'text', text: 'hi' }];

test('runAgent sums usage across tool-call rounds instead of keeping the last event', async () => {
  const events: AIEvent[] = [
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 } },
    { type: 'tool-call-detail', data: { name: 'search', description: 'd', groupId: 'g' } },
    { type: 'usage', usage: { inputTokens: 200, outputTokens: 30, cachedInputTokens: 120 } },
    { type: 'text-delta', text: 'done' },
  ];

  const result = await runAgent(fakeSession(events), textContents, undefined);

  assert.equal(result.text, 'done');
  assert.ok(result.usage, 'usage が集計されている');
  assert.equal(result.usage.inputTokens, 300);
  assert.equal(result.usage.outputTokens, 50);
  assert.equal(result.usage.cachedInputTokens, 200);
  assert.equal(result.tools.get('search'), 1);
});

test('runAgent leaves cachedInputTokens undefined when no round reports it', async () => {
  const events: AIEvent[] = [
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 8 } },
  ];

  const result = await runAgent(fakeSession(events), textContents, undefined);

  assert.ok(result.usage);
  assert.equal(result.usage.inputTokens, 30);
  assert.equal(result.usage.outputTokens, 13);
  assert.equal(result.usage.cachedInputTokens, undefined);
});
