// SPDX-License-Identifier: AGPL-3.0-or-later

/// models.dev のモデルカタログ (全プロバイダのモデル一覧) を取ってきて、キャッシュする。
/// ../teapot の `src/model-meta.ts` の移植 (使わない能力 (値段・modalities・effort) は落としてある)。
///
/// プロバイダ自身の `/models` と合わせて使う側は model-meta.ts。

export interface ModelMeta {
  id: string;
  name?: string;
  /** コンテキストウィンドウ (トークン) */
  contextLength?: number;
}

/** models.dev の 1 レコードのうち、ここで使う分 */
export type MdModel = {
  id?: string;
  name?: string;
  limit?: { context?: number };
};

export type MdProvider = { id?: string; api?: string | null; models?: Record<string, MdModel> };

const DB_URL = 'https://models.dev/api.json';
/** DB 全体は約 6MB。変わるのは日単位なので 1 時間で十分 */
const TTL = 60 * 60_000;
/** 失敗を毎回やり直さない (エージェントごとに 8 秒待つ事故を防ぐ) */
const NEGATIVE_TTL = 5 * 60_000;

type Snapshot = { at: number; providers: Map<string, MdProvider>; negative?: boolean };
let db: Snapshot | undefined;
let inFlight: Promise<Snapshot> | undefined;

const hostOf = (baseUrl: string | undefined): string => {
  try {
    return new URL(String(baseUrl ?? '')).host.toLowerCase();
  } catch {
    return '';
  }
};

const pathOf = (baseUrl: string | undefined): string => {
  try {
    return new URL(String(baseUrl ?? '')).pathname;
  } catch {
    return '';
  }
};

const fresh = (s: Snapshot | undefined): s is Snapshot =>
  !!s && Date.now() - s.at < (s.negative === true ? NEGATIVE_TTL : TTL);

/**
 * baseUrl に対応する models.dev のプロバイダを探す。
 *
 * ホストで引き、パスの食い違いだけをタイブレークに使う。ホスト一致だけだと、
 * 同じホストを複数のカタログに分けているプロバイダ (opencode / opencode-go など) で
 * 取り違える。パスが全く違うときはモデル数が多い (= 一般の) カタログを採る。
 */
export const providerFor = (providers: Map<string, MdProvider>, baseUrl: string | undefined): MdProvider | undefined => {
  const host = hostOf(baseUrl);
  if (!host) return undefined;
  const sameHost = [...providers.values()].filter(p => hostOf(p.api ?? undefined) === host);
  if (sameHost.length <= 1) return sameHost[0];
  const path = pathOf(baseUrl);
  const scored = sameHost
    .map(p => {
      const apiPath = pathOf(p.api ?? undefined);
      let common = 0;
      for (let i = 0; i < Math.min(apiPath.length, path.length) && apiPath[i] === path[i]; i++) common++;
      return { p, common, models: Object.keys(p.models ?? {}).length };
    })
    .sort((a, b) => b.common - a.common || b.models - a.models);
  return scored[0]?.p ?? sameHost[0];
};

export const loadDb = async (): Promise<Snapshot> => {
  if (fresh(db)) return db;
  if (inFlight !== undefined) return inFlight;
  const p = (async (): Promise<Snapshot> => {
    try {
      const res = await fetch(DB_URL, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, MdProvider>;
      const providers = new Map<string, MdProvider>();
      for (const [key, value] of Object.entries(json)) {
        if (value !== null && typeof value === 'object') providers.set(key, value);
      }
      const snapshot: Snapshot = { at: Date.now(), providers };
      db = snapshot;
      return snapshot;
    } catch {
      // 失敗を短く記憶する。空のマップは「分からない」であって「非対応」ではない
      const snapshot: Snapshot = { at: Date.now(), providers: new Map(), negative: true };
      db = snapshot;
      return snapshot;
    }
  })();
  inFlight = p;
  try {
    return await p;
  } finally {
    inFlight = undefined;
  }
};

/** models.dev の 1 レコード → こちらの形。無い項目は作らない */
export const metaFrom = (m: MdModel): ModelMeta => ({
  id: String(m.id ?? ''),
  ...(typeof m.name === 'string' ? { name: m.name } : {}),
  ...(typeof m.limit?.context === 'number' ? { contextLength: m.limit.context } : {}),
});

/** テスト用: キャッシュを捨てる */
export const resetModelDb = (): void => {
  db = undefined;
  inFlight = undefined;
};
