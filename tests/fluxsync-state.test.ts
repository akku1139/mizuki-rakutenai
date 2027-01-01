import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// The maps are read from ./data when the module loads, so prepare a scratch working directory first
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mizuki-fluxsync-'));
process.chdir(dir);
await fs.mkdir('data');
const link = { whID: 'w1', whToken: 't1', targetChannelID: 'd1' };
await fs.writeFile('data/fluxersync_fluxer.json', JSON.stringify({ f1: link }));
// fluxersync_discord.json is missing, as on the first start
const {
  getPairedThread,
  linkThreads,
  saveThreadPairs,
  saveWhMap,
  unlinkThread,
  whMapDiscord,
  whMapFluxer,
} = await import('../src/fluxsync/state.ts');

test.after(() => fs.rm(dir, { recursive: true, force: true }));

test('existing links are loaded and a missing file starts empty', () => {
  assert.deepEqual(whMapFluxer, { f1: link });
  assert.deepEqual(whMapDiscord, {});
});

test('saveWhMap writes both maps', async () => {
  whMapDiscord['d1'] = { whID: 'w2', whToken: 't2', targetChannelID: 'f1' };
  await saveWhMap();
  assert.deepEqual(JSON.parse(await fs.readFile('data/fluxersync_fluxer.json', 'utf8')), { f1: link });
  assert.deepEqual(JSON.parse(await fs.readFile('data/fluxersync_discord.json', 'utf8')), whMapDiscord);
});

test('linkThreads pairs threads in both directions and getPairedThread resolves either side', () => {
  linkThreads('d1', 'f1');
  assert.equal(getPairedThread('d1'), 'f1');
  assert.equal(getPairedThread('f1'), 'd1');
  assert.equal(getPairedThread('unknown'), undefined);
});

test('unlinkThread removes both directions', () => {
  unlinkThread('f1');
  assert.equal(getPairedThread('d1'), undefined);
  assert.equal(getPairedThread('f1'), undefined);
});

test('saveThreadPairs writes the pairs file', async () => {
  linkThreads('d2', 'f2');
  await saveThreadPairs();
  const saved = JSON.parse(await fs.readFile('data/fluxersync_threads.json', 'utf8'));
  assert.deepEqual(saved, { discord: { d2: 'f2' }, fluxer: { f2: 'd2' } });
});
