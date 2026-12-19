// SPDX-License-Identifier: AGPL-3.0-or-later

/// 安価 (>>n anchor) feature.
///
/// `>>5` と書くと、そのチャンネルでその後 5 番目に投稿した人に安価が当たる。

import type { Message, Snowflake } from 'discord.js';
import { discord } from './clients.ts';
import { error } from './log.ts';

interface Anka {
  /** 安価を出したメッセージ */
  msg: Message,
  /** 何番目の投稿に当たるか */
  target: number,
  /** ここまでに数えた投稿 */
  count: number,
}

/** 1 つの安価で指定できる番号の上限 */
const MAX_TARGET = 200;

const ankas = new Map<Snowflake, Anka>();

export const getAnkas = (): Array<{ target: number, count: number, channelId: string, authorId: string, url: string }> =>
  [...ankas.values()].map(a => ({
    target: a.target,
    count: a.count,
    channelId: a.msg.channelId,
    authorId: a.msg.author.id,
    url: a.msg.url,
  }));

/** この投稿で当たった安価を取り出す (当たったものは一覧から消える) */
const hitsBy = (m: Message): Anka[] => {
  const hits: Anka[] = [];
  for (const [key, anka] of ankas) {
    if (anka.count >= anka.target) { ankas.delete(key); continue; }
    if (m.channelId !== anka.msg.channelId || anka.target !== ++anka.count) continue;
    ankas.delete(key);
    hits.push(anka);
  }
  return hits;
};

/** 投稿に書かれた `>>n` を安価として登録する */
const register = (m: Message): void => {
  let i = 0;
  for (const anchor of m.content.match(/>>\d+/g) ?? []) {
    const target = Number(anchor.slice(2));
    if (target === 0 || target > MAX_TARGET) continue;
    ankas.set(`${m.id}+${i++}`, { msg: m, target, count: 0 });
  }
};

const onMessage = async (m: Message): Promise<void> => {
  if (m.author.bot) return;

  if (m.content === '=anka') {
    const list = [...ankas.values()]
      .filter(a => a.msg.channelId === m.channelId)
      .map(a => `>>${a.target} (${a.count}/${a.target}) ${a.msg.url}`);
    await m.reply(list.length === 0 ? 'このチャンネルで進行中の安価はありません' : list.join('\n'));
    return;
  }

  const hits = hitsBy(m);
  // 自分の投稿は数えないよう、当たりを見たあとで登録する
  register(m);
  if (hits.length > 0) {
    await m.reply('安価されました\n' + hits.map(a => `[>>${a.target}](${a.msg.url}) <@${a.msg.author.id}>\n`).join(''));
  }
};

export const setupAnka = (): void => {
  discord.on('messageCreate', m => void onMessage(m).catch(e => error(m.id, ': anka failed\n', e)));
};
