// SPDX-License-Identifier: AGPL-3.0-or-later

/// 検索クエリの日時 (`before:` `after:` `during:` `on:`) の解釈。
/// 日付だけの指定は、日本時間の 0 時として扱う。

/** 日本時間での日付解釈 (この bot の他の文脈と揃える) */
export const TZ_MS = 9 * 3_600_000;

/** `7d` `24h` `2w` `30m` のような相対指定と、`2026-10-01` / `2026-10` / `2026` の絶対指定 */
export const parseWhen = (value: string, now = Date.now()): number | undefined => {
  const v = value.trim().toLowerCase().replace(/^["「]|["」]$/g, '');
  if (v === '') return undefined;
  const relative = /^(\d+)\s*(m|h|d|w|mo|y)$/.exec(v);
  if (relative) {
    const n = Number(relative[1]);
    const unit = relative[2]!;
    const ms = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000
      : unit === 'w' ? 7 * 86_400_000 : unit === 'mo' ? 30 * 86_400_000 : 365 * 86_400_000;
    return now - n * ms;
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (day) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) - TZ_MS;
  const month = /^(\d{4})-(\d{2})$/.exec(v);
  if (month) return Date.UTC(Number(month[1]), Number(month[2]) - 1, 1) - TZ_MS;
  const year = /^(\d{4})$/.exec(v);
  if (year) return Date.UTC(Number(year[1]), 0, 1) - TZ_MS;
  const parsed = Date.parse(v);
  return Number.isNaN(parsed) ? undefined : parsed;
};

/** during:day / week / month / year を、その期間の開始時刻にする */
export const duringStart = (value: string, now: number): number | undefined => {
  const unit = value.toLowerCase().replace(/^["「]|["」]$/g, '');
  const ms = unit === 'day' || unit === 'today' ? 86_400_000
    : unit === 'week' ? 7 * 86_400_000
      : unit === 'month' ? 30 * 86_400_000
        : unit === 'year' ? 365 * 86_400_000
          : undefined;
  return ms === undefined ? undefined : now - ms;
};
