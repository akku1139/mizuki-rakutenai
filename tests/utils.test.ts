// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numberMessageLinks, splitLongString, suppressEmbeds } from '../src/utils.ts';

test('splitLongString parts are within the length and join back to the original', () => {
  const text = Array.from({ length: 50 }, (_, i) => 'x'.repeat(i % 13) + '\n').join('') + 'y'.repeat(40);
  const parts = splitLongString(text, 16);
  assert.equal(parts.join(''), text);
  for (const p of parts) assert.ok(p.length <= 16 && p.length > 0, JSON.stringify(p));
});

test('splitLongString splits a long code block into balanced fences with the language', () => {
  const body = Array.from({ length: 20 }, (_, i) => `const value${i} = ${i};`).join('\n');
  const text = `説明\n\`\`\`ts\n${body}\n\`\`\`\nおわり`;
  const parts = splitLongString(text, 80);
  for (const part of parts) {
    assert.ok(part.length <= 80, `長すぎる: ${part.length}`);
    const fences = part.split('```').length - 1;
    assert.equal(fences % 2, 0, `フェンスが閉じていない: ${JSON.stringify(part)}`);
  }
  // 分割されたコードは言語タグを引き継ぐ
  const codeParts = parts.filter(p => p.includes('```ts'));
  assert.ok(codeParts.length >= 2, 'コードが分割されていない');
  for (const part of codeParts) assert.match(part, /```ts\n[\s\S]*\n```/);
  // 本文は失われない
  const joined = parts.join('');
  for (let i = 0; i < 20; i++) assert.ok(joined.includes(`const value${i} = ${i};`), `value${i} が消えた`);
});

test('suppressEmbeds wraps bare URLs and markdown links, but not code', () => {
  assert.equal(suppressEmbeds('see https://github.com/ now'), 'see <https://github.com/> now');
  assert.equal(suppressEmbeds('[GitHub](https://github.com/)'), '[GitHub](<https://github.com/>)');
  assert.equal(suppressEmbeds('already <https://github.com/>'), 'already <https://github.com/>');
  assert.equal(suppressEmbeds('https://example.com/a?b=1&c=2.'), '<https://example.com/a?b=1&c=2>.');
  assert.equal(suppressEmbeds('`https://github.com/`'), '`https://github.com/`');
  assert.equal(suppressEmbeds('```\nhttps://github.com/\n```'), '```\nhttps://github.com/\n```');
  assert.equal(suppressEmbeds('両方 https://a.example/ と [b](https://b.example/)'),
    '両方 <https://a.example/> と [b](<https://b.example/>)');
});

test('numberMessageLinks replaces message links with numbered references', () => {
  const a = 'https://discord.com/channels/1/2/3';
  const b = 'https://discord.com/channels/1/2/4';
  assert.equal(
    numberMessageLinks(`前 ${a} 中 ${b} 後 ${a}`),
    `前 [\(1\)](<${a}>) 中 [\(2\)](<${b}>) 後 [\(1\)](<${a}>)`,
  );
  // fluxer も同じ
  assert.equal(
    numberMessageLinks('https://fluxer.app/channels/9/8/7'),
    '[\(1\)](<https://fluxer.app/channels/9/8/7>)',
  );
  // チャンネルだけのリンクは触らない
  assert.equal(numberMessageLinks('https://discord.com/channels/1/2'), 'https://discord.com/channels/1/2');
  // すでに番号付きのものは二重にしない
  const numbered = `[\(1\)](<${a}>)`;
  assert.equal(numberMessageLinks(numbered), numbered);
  // コードの中は触らない
  assert.equal(numberMessageLinks('`' + a + '`'), '`' + a + '`');
  assert.equal(numberMessageLinks('```\n' + a + '\n```'), '```\n' + a + '\n```');
});

test('numbered message links are not wrapped again by suppressEmbeds', () => {
  const a = 'https://discord.com/channels/1/2/3';
  assert.equal(suppressEmbeds(numberMessageLinks(`see ${a}`)), `see [\(1\)](<${a}>)`);
});
