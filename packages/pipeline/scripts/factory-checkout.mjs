import { spawnSync } from 'node:child_process';

/**
 * 工場の入口 (定期タスクと確認の窓口が実行するもの) を build・実行してよい
 * チェックアウトか (H-3)。作業中のコードを定期タスクが build して動かさないように、
 * 次のどちらかなら 'checkout-not-clean' を返す。
 * - リポジトリの現在のブランチが main でない
 * - packages/ の下と、scripts/review-inbox.mjs・pnpm-lock.yaml・tsconfig.base.json に、
 *   コミットしていない変更 (追跡しているファイルの変更、追跡していないファイル) がある
 * それ以外 (docs/、scripts/ のほかのファイルなど) は見ない。問題がなければ null。
 *
 * テストのためだけに、DAIFUGO_FACTORY_SKIP_CHECKOUT_CHECK=1 で検査を切れる
 * (定期タスクの手順書には書かない)。
 */
/** 入口が build・実行するコードと、その依存の固定。 */
export const CHECKED_PATHS = [
  'packages/',
  'scripts/review-inbox.mjs',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
];

export function checkoutProblem(
  repositoryRoot,
  env = process.env,
  run = spawnSync,
) {
  if (env.DAIFUGO_FACTORY_SKIP_CHECKOUT_CHECK === '1') return null;
  const git = (args) =>
    run('git', ['-C', repositoryRoot, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (
    branch.error ||
    branch.status !== 0 ||
    String(branch.stdout).trim() !== 'main'
  ) {
    return 'checkout-not-clean';
  }
  const status = git([
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--',
    ...CHECKED_PATHS,
  ]);
  if (
    status.error ||
    status.status !== 0 ||
    String(status.stdout).trim() !== ''
  ) {
    return 'checkout-not-clean';
  }
  return null;
}
