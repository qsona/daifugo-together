import type { ReconciliationStats } from '../pipeline/dual-judgement.js';
import type {
  FactorySignalSnapshot,
  SignalsRepository,
} from './signals-repository.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1_000;
export const SIGNAL_DEFAULT_DAYS = 7;
export const SIGNAL_MAX_DAYS = 31;
/**
 * 結果を使い回す時間。集計は全期間の走査と照合 1 件ごとの問い合わせを含み、
 * ゲームと同じプロセスの SQLite で同期に走るので、続けて呼ばれても DB を読まない。
 */
export const SIGNAL_CACHE_MS = 30_000;

export interface FactorySignals extends FactorySignalSnapshot {
  generatedAt: number;
  /** 動いているサーバーの版 (commit の SHA)。わからなければ null。 */
  version: string | null;
  /** 2 ベンダーの照合の集計 (dual stats と同じ)。照合の機能がなければ null。 */
  reconciliationStats: ReconciliationStats | null;
}

export type FactorySignalsResult =
  | { status: 200; body: FactorySignals }
  | { status: 400; body: { error: 'invalid_days' } };

/**
 * Fly のマシンの実行時の環境変数 FLY_IMAGE_REF (例: registry.fly.io/app:<label>) から、
 * 出荷のときに付けた image label (deploy.yml は commit の SHA を付ける) を取り出す。
 * SHA の形でなければ null。
 */
export function versionFromImageRef(
  imageRef: string | undefined,
): string | null {
  if (!imageRef) return null;
  const withoutDigest = imageRef.split('@')[0]!;
  const label = withoutDigest.slice(withoutDigest.lastIndexOf(':') + 1);
  return /^[0-9a-f]{7,40}$/u.test(label) ? label : null;
}

export class FactorySignalsService {
  readonly #repository: Pick<SignalsRepository, 'snapshot'>;
  readonly #now: () => number;
  readonly #version: string | null;
  readonly #reconciliationStats: (() => ReconciliationStats) | undefined;
  readonly #cacheMs: number;
  readonly #cache = new Map<number, { at: number; body: FactorySignals }>();

  constructor(
    repository: Pick<SignalsRepository, 'snapshot'>,
    options: {
      now?: () => number;
      version?: string | null;
      reconciliationStats?: () => ReconciliationStats;
      cacheMs?: number;
    } = {},
  ) {
    this.#repository = repository;
    this.#now = options.now ?? Date.now;
    this.#version = options.version ?? null;
    this.#reconciliationStats = options.reconciliationStats;
    this.#cacheMs = options.cacheMs ?? SIGNAL_CACHE_MS;
  }

  /**
   * 今日 (日本時間) を含む直近 days 日を、日ごとに集計する。days は 1〜31、既定は 7。
   */
  signals(parameters: URLSearchParams): FactorySignalsResult {
    const raw = parameters.get('days');
    const days = raw === null ? SIGNAL_DEFAULT_DAYS : Number(raw);
    if (
      (raw !== null && !/^\d+$/u.test(raw)) ||
      !Number.isSafeInteger(days) ||
      days < 1 ||
      days > SIGNAL_MAX_DAYS
    ) {
      return { status: 400, body: { error: 'invalid_days' } };
    }
    const now = this.#now();
    const cached = this.#cache.get(days);
    if (cached && now >= cached.at && now - cached.at < this.#cacheMs) {
      return { status: 200, body: cached.body };
    }
    const startOfToday =
      Math.floor((now + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS;
    const since = startOfToday - (days - 1) * DAY_MS;
    const until = now + 1;
    const body: FactorySignals = {
      generatedAt: now,
      version: this.#version,
      ...this.#repository.snapshot(since, until, now),
      reconciliationStats: this.#reconciliationStats?.() ?? null,
    };
    this.#cache.set(days, { at: now, body });
    return { status: 200, body };
  }
}
