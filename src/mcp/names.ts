// SPDX-License-Identifier: AGPL-3.0-or-later

/// MCP のツールを、モデルに見せる名前 (`mcp__サーバー__ツール`) と行き来する。

/** サーバー名とツール名を、モデルに見せる 1 つの名前にする */
export const flattenToolName = (server: string, tool: string): string =>
  `mcp__${server.replace(/__/g, '_')}__${tool}`;

/** `mcp__サーバー__ツール` を分ける。その形でなければ null */
export const splitToolName = (flat: string): { server: string, tool: string } | null => {
  if (!flat.startsWith('mcp__')) return null;
  const rest = flat.slice('mcp__'.length);
  const at = rest.indexOf('__');
  if (at <= 0 || at === rest.length - 2) return null;
  return { server: rest.slice(0, at), tool: rest.slice(at + 2) };
};
