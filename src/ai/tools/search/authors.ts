// SPDX-License-Identifier: AGPL-3.0-or-later

/// `from:` の値 (ユーザー ID か名前) を、ユーザー ID にする。

import type { MessageContext } from '../types.ts';

/** from: はユーザー ID でも名前でも書ける。名前はメンバーから引く */
export const resolveAuthors = async ({ msg }: MessageContext, names: readonly string[]): Promise<{ ids: string[], unresolved: string[] }> => {
  const members = msg.guild!.members;
  const ids: string[] = [];
  const unresolved: string[] = [];
  for (const from of names) {
    if (/^\d+$/.test(from)) { ids.push(from); continue; }
    const nameMatches = (m: { user: { username: string, globalName: string | null }, displayName: string }) =>
      m.user.username.toLowerCase().includes(from)
      || (m.user.globalName ?? '').toLowerCase().includes(from)
      || m.displayName.toLowerCase().includes(from);
    const cached = [...members.cache.values()].find(nameMatches);
    if (cached !== undefined) { ids.push(cached.id); continue; }
    // キャッシュに無い名前はサーバーに問い合わせる
    try {
      const found = await members.fetch({ query: from, limit: 5 });
      const hit = [...found.values()].find(nameMatches);
      if (hit !== undefined) ids.push(hit.id);
      else unresolved.push(from);
    } catch {
      unresolved.push(from);
    }
  }
  return { ids, unresolved };
};
