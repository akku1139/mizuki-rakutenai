import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISCORD_USER_ID, FLUXER_USER_ID } from '../src/clients.ts';
import { buildSystemPrompt } from '../src/ai/prompt.ts';

test('the system prompt names both bot accounts', async () => {
  const prompt = await buildSystemPrompt(null);
  assert.ok(prompt.includes(`<@${DISCORD_USER_ID}>, <@${FLUXER_USER_ID}>`));
  assert.ok(prompt.includes('瑞稀(mizuki)'));
});
