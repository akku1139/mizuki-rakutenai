import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFileFromUrl, getFileName, isEffectivelyEmpty, numberMessageLinks, splitLongString, suppressEmbeds } from '../src/utils.ts';

test('splitLongString keeps short text as one part', () => {
  assert.deepEqual(splitLongString('abc', 3), ['abc']);
  assert.deepEqual(splitLongString('', 3), ['']);
});

test('splitLongString cuts after the last newline that fits, keeping the newline', () => {
  assert.deepEqual(splitLongString('aa\nbb\ncc', 6), ['aa\nbb\n', 'cc']);
});

test('splitLongString cuts at the length when a part has no newline', () => {
  assert.deepEqual(splitLongString('abcdefg', 3), ['abc', 'def', 'g']);
});

test('splitLongString parts are within the length and join back to the original', () => {
  const text = Array.from({ length: 50 }, (_, i) => 'x'.repeat(i % 13) + '\n').join('') + 'y'.repeat(40);
  const parts = splitLongString(text, 16);
  assert.equal(parts.join(''), text);
  for (const p of parts) assert.ok(p.length <= 16 && p.length > 0, JSON.stringify(p));
});

test('isEffectivelyEmpty ignores half-width and full-width spaces and newlines', () => {
  assert.equal(isEffectivelyEmpty(''), true);
  assert.equal(isEffectivelyEmpty(' 　\n\r\n'), true);
  assert.equal(isEffectivelyEmpty(' a '), false);
});

test('getFileName takes the last path segment and drops a size suffix after a colon', () => {
  assert.equal(getFileName('https://pbs.twimg.com/media/G53TrWRbYAEXaOP.jpg:medium'), 'G53TrWRbYAEXaOP.jpg');
  assert.equal(getFileName('https://cdn.example.com/a/b/image.png?width=100'), 'image.png');
  assert.equal(getFileName('https://example.com/'), '');
});

test('getFileName returns an empty string for an invalid URL', t => {
  t.mock.method(console, 'error', () => {});
  assert.equal(getFileName('not a url'), '');
});

test('createFileFromUrl keeps the content type and falls back to text/plain', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('.png')
      ? new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))
      : new Response(new Blob(['hello'])));

  const png = await createFileFromUrl('https://example.com/a.png', 'a.png');
  assert.equal(png.name, 'a.png');
  assert.equal(png.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [1, 2, 3]);

  const txt = await createFileFromUrl('https://example.com/a', 'a');
  assert.equal(txt.type, 'text/plain');
  assert.equal(await txt.text(), 'hello');
});

test('createFileFromUrl throws when the response is not ok', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('gone', { status: 404, statusText: 'Not Found' }));
  await assert.rejects(createFileFromUrl('https://example.com/x', 'x.png'), /failed to fetch x\.png: 404 Not Found/);
});

test('splitLongString keeps a fitting code block in one part', () => {
  const text = 'まえ\n```ts\nconst x = 1;\n```\nあと';
  assert.deepEqual(splitLongString(text, 40), [text]);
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

test('splitLongString handles an unclosed code fence', () => {
  const text = `まえ\n\`\`\`js\n${'const a = 1;\n'.repeat(10)}`;
  const parts = splitLongString(text, 60);
  for (const part of parts) assert.ok(part.length <= 60);
  assert.ok(parts.some(p => p.includes('```js')));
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

test('suppressEmbeds does not wrap the label when it is itself a URL (#48)', () => {
  assert.equal(
    suppressEmbeds('[https://github.com/tqmane](https://github.com/tqmane)'),
    '[https://github.com/tqmane](<https://github.com/tqmane>)',
  );
  assert.equal(
    suppressEmbeds('たまねのGitHubは [https://github.com/tqmane](https://github.com/tqmane) だよ。'),
    'たまねのGitHubは [https://github.com/tqmane](<https://github.com/tqmane>) だよ。',
  );
  // すでに <...> で囲まれた Discord リンクはそのまま (ラベルも dest も二重にしない)
  assert.equal(
    suppressEmbeds('[vyline](<https://discord.com/channels/@me/1437420093259907175/1565676859423719485>)'),
    '[vyline](<https://discord.com/channels/@me/1437420093259907175/1565676859423719485>)',
  );
});

test('suppressEmbeds keeps balanced parens inside a link URL (#23)', () => {
  assert.equal(
    suppressEmbeds('[wiki.postmarketos.org](https://wiki.postmarketos.org/wiki/OnePlus_6T_(oneplus-fajita))'),
    '[wiki.postmarketos.org](<https://wiki.postmarketos.org/wiki/OnePlus_6T_(oneplus-fajita)>)',
  );
  // モデル出力にあった **([...](...)))** の形。括弧の対応を保って <> で囲む
  assert.equal(
    suppressEmbeds('**([wiki.postmarketos.org](https://wiki.postmarketos.org/wiki/OnePlus_6T_(oneplus-fajita)))**'),
    '**([wiki.postmarketos.org](<https://wiki.postmarketos.org/wiki/OnePlus_6T_(oneplus-fajita)>))**',
  );
  // 裸 URL でも括弧を URL の一部として含める
  assert.equal(
    suppressEmbeds('see https://en.wikipedia.org/wiki/Foo_(bar) now'),
    'see <https://en.wikipedia.org/wiki/Foo_(bar)> now',
  );
});

test('suppressEmbeds is idempotent on the fixed URL cases', () => {
  for (const input of [
    '[https://github.com/tqmane](https://github.com/tqmane)',
    '**([wiki.postmarketos.org](https://wiki.postmarketos.org/wiki/OnePlus_6T_(oneplus-fajita)))**',
    'see https://en.wikipedia.org/wiki/Foo_(bar) now',
    'already <https://github.com/> and [b](<https://b.example/>)',
  ]) {
    const once = suppressEmbeds(input);
    assert.equal(suppressEmbeds(once), once, input);
  }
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

test('an explicit markdown link keeps its label and only gets <>', () => {
  const a = 'https://discord.com/channels/1/2/3';
  // ラベルは残し、URL を <> で囲むだけ (番号に置き換えない)
  assert.equal(numberMessageLinks(`[この発言](${a}) を見て`), `[この発言](<${a}>) を見て`);
  // そのあと suppressEmbeds を通しても変わらない (冪等)
  assert.equal(suppressEmbeds(numberMessageLinks(`[この発言](${a}) を見て`)), `[この発言](<${a}>) を見て`);
  // 裸の URL は番号付きになる
  assert.equal(
    suppressEmbeds(numberMessageLinks(`[この発言](${a}) と ${a}`)),
    `[この発言](<${a}>) と [\(1\)](<${a}>)`,
  );
});
