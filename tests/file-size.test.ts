// SPDX-License-Identifier: AGPL-3.0-or-later

// ファイルを小さく保つための決まり (AGENTS.md「ファイルの大きさ」)。
// 小さいモデルでも 1 ファイルを丸ごと読んで直せるように、行数に上限を置く。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
/** ソース 1 ファイルの上限 (行) */
const MAX_SOURCE_LINES = 200;
/** テスト 1 ファイルの上限 (行)。テストは互いに独立しているので、ソースより緩い */
const MAX_TEST_LINES = 350;

const tsFilesIn = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.ts'))
    .map(name => path.join(dir, name));

const sources = [...tsFilesIn('src'), 'index.ts', 'emojisync.ts', 'purge.ts'];
const tests = tsFilesIn('tests');

const linesOf = (file: string): string[] => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');

test('1 ファイルは上限の行数に収まり、SPDX ヘッダーで始まる', () => {
  const problems: string[] = [];
  for (const [files, max] of [[sources, MAX_SOURCE_LINES], [tests, MAX_TEST_LINES]] as const) {
    for (const file of files) {
      const lines = linesOf(file);
      // 末尾の改行のぶんを数えない
      const count = lines.at(-1) === '' ? lines.length - 1 : lines.length;
      if (count > max) problems.push(`${file}: ${count} 行 (上限 ${max})。役割ごとに別のファイルへ分けてください`);
      if (lines[0] !== '// SPDX-License-Identifier: AGPL-3.0-or-later') problems.push(`${file}: 1 行目に SPDX ヘッダーがありません`);
    }
  }
  assert.deepEqual(problems, []);
});
