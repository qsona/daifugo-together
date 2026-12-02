import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * パイプラインのトークンの権限。
 *
 * - full: ADMIN_PIPELINE_TOKEN。すべての入口が通る。
 * - judge: Claude の側の審査の実行用。判定すべき提案の一覧と、Claude の側の判定の記録だけ。
 * - read: 日次報告と監視用。信号と照合の集計と、実装のジョブの一覧だけ。提案の本文を返す入口は読めない。
 */
export type AdminTokenScope = 'full' | 'judge' | 'read';
export type ScopedAdminTokenScope = Exclude<AdminTokenScope, 'full'>;

/** Bearer トークンで守られている入口の一覧。新しい入口はここに足す。 */
export const ADMIN_ROUTES = [
  // 審査 (E6 / CX-01) と実装ジョブ
  'pipeline.screening.list',
  'pipeline.proposal.check',
  'pipeline.proposal.judge',
  'pipeline.proposal.approveSpec',
  'pipeline.proposal.amendSpec',
  'pipeline.jobs.next',
  'pipeline.jobs.get',
  'pipeline.jobs.list',
  'pipeline.jobs.update',
  'pipeline.jobs.fail',
  'pipeline.jobs.retry',
  // 2 ベンダーの審査
  'pipeline.sideJudgements.pending',
  'pipeline.sideJudgement.record',
  'pipeline.reconciliations.list',
  'pipeline.reconciliations.stats',
  'pipeline.proposal.reopen',
  // ルールの管理
  'rules.get',
  'rules.enable',
  'rules.disable',
  'rules.priority',
  'rules.conflictEvents',
  'rules.setSnapshot',
  // 工場の信号
  'factory.signals',
] as const;
export type AdminRoute = (typeof ADMIN_ROUTES)[number];

/**
 * 全権限以外のトークンが通る入口の許可の一覧。ここに書いていない入口は、全権限の
 * トークンだけが通る (許可の書き忘れが、権限の広がりにならないようにする)。
 */
export const SCOPED_ROUTE_PERMISSIONS: Readonly<
  Partial<Record<AdminRoute, readonly ScopedAdminTokenScope[]>>
> = {
  'pipeline.sideJudgements.pending': ['judge'],
  'pipeline.sideJudgement.record': ['judge'],
  'pipeline.reconciliations.stats': ['read'],
  // ジョブの行だけ (提案の本文を含まない)。承認後の連鎖が、進める対象を探すため。
  'pipeline.jobs.list': ['read'],
  'factory.signals': ['read'],
};

export function scopeAllows(
  scope: AdminTokenScope,
  route: AdminRoute,
): boolean {
  if (scope === 'full') return true;
  return SCOPED_ROUTE_PERMISSIONS[route]?.includes(scope) ?? false;
}

export interface ScopedAdminTokens {
  judge?: string;
  read?: string;
}

function sameSecret(actual: string, expected: string): boolean {
  const actualHash = createHash('sha256').update(actual).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

/**
 * Bearer トークンから権限を決める。どれにも一致しなければ null。
 * 時間差で一致した種類が漏れないよう、設定済みのトークンはすべて比較する。
 */
export function resolveAdminTokenScope(
  token: string | null,
  fullToken: string,
  scoped: ScopedAdminTokens = {},
): AdminTokenScope | null {
  if (token === null) return null;
  const full = sameSecret(token, fullToken);
  const judge = scoped.judge !== undefined && sameSecret(token, scoped.judge);
  const read = scoped.read !== undefined && sameSecret(token, scoped.read);
  if (full) return 'full';
  if (judge) return 'judge';
  if (read) return 'read';
  return null;
}

/**
 * 環境変数から、権限を絞ったトークンを読む。空 (未設定または空文字) なら、その権限の
 * トークンは存在しない。値はエラーの文言にも出さない。
 */
export function scopedAdminTokensFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  fullToken: string | undefined,
): ScopedAdminTokens {
  const read = (name: string): string | undefined => {
    const value = environment[name];
    if (value === undefined || value === '') return undefined;
    if (value.length < 32) {
      throw new Error(`${name} must be at least 32 characters`);
    }
    return value;
  };
  const judge = read('ADMIN_PIPELINE_JUDGE_TOKEN');
  const readOnly = read('ADMIN_PIPELINE_READ_TOKEN');
  if ((judge !== undefined || readOnly !== undefined) && !fullToken) {
    throw new Error(
      'ADMIN_PIPELINE_JUDGE_TOKEN and ADMIN_PIPELINE_READ_TOKEN require ADMIN_PIPELINE_TOKEN',
    );
  }
  const values = [fullToken, judge, readOnly].filter(
    (value): value is string => value !== undefined && value !== '',
  );
  if (new Set(values).size !== values.length) {
    throw new Error(
      'ADMIN_PIPELINE_TOKEN, ADMIN_PIPELINE_JUDGE_TOKEN, and ADMIN_PIPELINE_READ_TOKEN must all differ',
    );
  }
  return {
    ...(judge === undefined ? {} : { judge }),
    ...(readOnly === undefined ? {} : { read: readOnly }),
  };
}
