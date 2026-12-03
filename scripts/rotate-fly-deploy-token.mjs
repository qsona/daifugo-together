#!/usr/bin/env node
// 本番デプロイ用の Fly トークン(GitHub の production environment の secret
// `FLY_API_TOKEN`)を、期限が近づいたら入れ替える。
// 手順と launchd への登録: docs/runbooks/E13-production.md「デプロイ用トークンの入れ替え」
//
//   node scripts/rotate-fly-deploy-token.mjs            期限まで 60 日を切っていたら入れ替える
//   node scripts/rotate-fly-deploy-token.mjs --dry-run  確認だけ(トークンを作らない)
//   node scripts/rotate-fly-deploy-token.mjs --force    期限に関係なく入れ替える
//
// トークンの値は、`fly tokens create` の標準出力から `gh secret set` の標準入力と、
// 確認用の `fly status` の環境変数へ渡すだけで、表示・ログ・ファイルには出さない。
// 失敗したときは、確認の窓口(dev-state の inbox)に human-task を 1 件出す。

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG = Object.freeze({
  app: 'daifugo-together',
  repo: 'qsona/daifugo-together',
  environment: 'production',
  secret: 'FLY_API_TOKEN',
  tokenName: 'github-production',
  expiry: '2160h', // 90 日
  renewWithinDays: 60,
  inboxDir: '/Users/qsona/dev-state/daifugo-together/inbox',
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** `fly tokens list` の表を読む。値ではなく ID・名前・期限だけが出る。 */
export function parseTokenTable(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.includes('│')) continue;
    const cells = line.split('│').map((cell) => cell.trim());
    if (cells[0] === 'ID' || cells.length < 5) continue;
    const [id, name, createdBy, expiresAt, revokedAt] = cells;
    if (!id) continue;
    rows.push({
      id,
      name,
      createdBy,
      expiresAt: parseFlyTime(expiresAt),
      revoked: revokedAt !== '',
    });
  }
  return rows;
}

/** "2027-03-02 07:45:28 +0000 UTC" を Date にする。読めなければ null。 */
export function parseFlyTime(value) {
  const match =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})/.exec(value);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 入れ替えるかどうかを決める。 */
export function planRotation(
  tokens,
  now,
  { tokenName, renewWithinDays, force = false },
) {
  const active = tokens.filter(
    (token) =>
      token.name === tokenName &&
      !token.revoked &&
      (token.expiresAt === null || token.expiresAt.getTime() > now.getTime()),
  );
  const latest = active
    .map((token) => token.expiresAt)
    .filter((date) => date !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const daysLeft = latest ? (latest.getTime() - now.getTime()) / DAY_MS : null;
  const base = { activeIds: active.map((token) => token.id), daysLeft };
  if (force) return { ...base, rotate: true, reason: '--force' };
  if (active.length === 0)
    return { ...base, rotate: true, reason: '有効なトークンがない' };
  if (daysLeft === null)
    return { ...base, rotate: true, reason: '期限を読めない' };
  if (daysLeft < renewWithinDays) {
    return {
      ...base,
      rotate: true,
      reason: `期限まで ${Math.floor(daysLeft)} 日`,
    };
  }
  return {
    ...base,
    rotate: false,
    reason: `期限まで ${Math.floor(daysLeft)} 日`,
  };
}

/** 外に出す文字列から、トークンらしいものを消す。 */
export function redact(text) {
  return String(text)
    .replace(/FlyV1\s+\S+/g, 'FlyV1 [redacted]')
    .replace(/fm\d_[A-Za-z0-9_+/=,-]+/g, '[redacted]');
}

export function isDeployToken(value) {
  return /^FlyV1 \S+$/.test(value);
}

class RotationError extends Error {}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options.env ?? process.env,
    input: options.input,
    timeout: 120_000,
  });
  if (result.error)
    throw new RotationError(
      `${command} ${args[0]} を起動できない: ${result.error.message}`,
    );
  if (result.status !== 0) {
    throw new RotationError(
      `${command} ${args.slice(0, 3).join(' ')} が失敗した(終了コード ${result.status}): ${redact(result.stderr).trim().slice(0, 500)}`,
    );
  }
  return result;
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${redact(message)}`);
}

function listTokens() {
  return parseTokenTable(
    run('fly', ['tokens', 'list', '--app', CONFIG.app]).stdout,
  );
}

function rotate(plan) {
  const before = new Set(listTokens().map((token) => token.id));
  const token = run('fly', [
    'tokens',
    'create',
    'deploy',
    '--app',
    CONFIG.app,
    '--name',
    CONFIG.tokenName,
    '--expiry',
    CONFIG.expiry,
  ]).stdout.trim();
  const created = listTokens().filter(
    (entry) => !before.has(entry.id) && entry.name === CONFIG.tokenName,
  );
  const createdIds = created.map((entry) => entry.id);
  let secretSet = false;
  try {
    if (!isDeployToken(token))
      throw new RotationError(
        'fly tokens create の出力が "FlyV1 ..." の 1 行ではない',
      );
    if (created.length !== 1)
      throw new RotationError(
        `作ったトークンを一覧で 1 件に特定できない(${created.length} 件)`,
      );
    // 新しいトークンでこのアプリを読めることを確かめる。
    run('fly', ['status', '--app', CONFIG.app], {
      env: { ...process.env, FLY_API_TOKEN: token, FLY_ACCESS_TOKEN: token },
    });
    run(
      'gh',
      [
        'secret',
        'set',
        CONFIG.secret,
        '--env',
        CONFIG.environment,
        '--repo',
        CONFIG.repo,
      ],
      {
        input: token,
      },
    );
    secretSet = true;
  } finally {
    if (!secretSet && createdIds.length > 0) {
      try {
        run('fly', ['tokens', 'revoke', ...createdIds]);
        log(
          `secret を更新できなかったので、作ったトークン ${createdIds.join(', ')} を失効させた`,
        );
      } catch (error) {
        log(
          `作ったトークン ${createdIds.join(', ')} の失効にも失敗した: ${error.message}`,
        );
      }
    }
  }
  log(
    `${CONFIG.repo} の ${CONFIG.environment}/${CONFIG.secret} を新しいトークン ${createdIds[0]}(期限 ${created[0].expiresAt?.toISOString() ?? '不明'})に入れ替えた`,
  );
  if (plan.activeIds.length > 0) {
    try {
      run('fly', ['tokens', 'revoke', ...plan.activeIds]);
      log(`古いトークン ${plan.activeIds.join(', ')} を失効させた`);
    } catch (error) {
      throw new RotationError(
        `新しいトークンへの入れ替えは済んだが、古いトークン ${plan.activeIds.join(', ')} の失効に失敗した: ${error.message}`,
      );
    }
  }
}

function reportFailure(message) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const today = new Date().toISOString().slice(0, 10);
  const body = [
    '# Fly のデプロイ用トークンの自動入れ替えが失敗した',
    '',
    '## 何の話か',
    '',
    `本番デプロイ(GitHub Actions の \`deploy.yml\`)が使う \`${CONFIG.environment}\` environment の secret \`${CONFIG.secret}\` を、`,
    `Mac の launchd が週 1 回 \`scripts/rotate-fly-deploy-token.mjs\` で入れ替えている。今回の実行が失敗した。`,
    '古いトークンの期限が切れると、本番へのデプロイが `invalid token` で失敗する。',
    '',
    '## 失敗の内容',
    '',
    '```text',
    redact(message),
    '```',
    '',
    '## 確かめること',
    '',
    '- `fly auth whoami` と `gh auth status` がログイン済みか(どちらかが切れていると失敗する)',
    `- 現在のトークンの期限: \`fly tokens list --app ${CONFIG.app}\``,
    '- 直したら、ターミナルで `node scripts/rotate-fly-deploy-token.mjs` を実行する(期限が近くなければ何もしない。すぐ入れ替えるなら `--force`)',
    '- ログ: `~/Library/Logs/daifugo-fly-token-rotation.log`',
    '- 手順: `docs/runbooks/E13-production.md`「デプロイ用トークンの入れ替え」',
  ].join('\n');
  const tempDir = mkdtempSync(join(tmpdir(), 'fly-token-rotation-'));
  try {
    const file = join(tempDir, 'body.md');
    writeFileSync(file, `${body}\n`);
    const result = spawnSync(
      process.execPath,
      [
        join(scriptDir, 'review-inbox.mjs'),
        'add',
        '--kind',
        'human-task',
        '--requested-by',
        'fly-token-rotation',
        '--file',
        file,
        '--ref',
        `fly-token-rotation:${today}`,
        '--once',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, REVIEW_INBOX_DIR: CONFIG.inboxDir },
      },
    );
    log(
      `確認の窓口への依頼: ${result.status === 0 ? result.stdout.trim() : `失敗 ${result.stderr.trim()}`}`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  spawnSync('osascript', [
    '-e',
    'display notification "Fly のデプロイ用トークンの入れ替えが失敗しました。確認の窓口を見てください。" with title "daifugo-together"',
  ]);
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const unknown = argv.filter(
    (arg) => arg !== '--dry-run' && arg !== '--force',
  );
  if (unknown.length > 0) {
    console.error(
      `不明な引数: ${unknown.join(' ')}(使えるのは --dry-run / --force)`,
    );
    return 2;
  }
  try {
    // ログインが切れていないかを毎回確かめる(入れ替えのときに初めて気づかないように)。
    run('fly', ['auth', 'whoami']);
    run('gh', ['auth', 'status', '--hostname', 'github.com']);
    const plan = planRotation(listTokens(), new Date(), { ...CONFIG, force });
    log(
      `判定: ${plan.rotate ? '入れ替える' : '入れ替えない'}(${plan.reason})。有効なトークン: ${plan.activeIds.join(', ') || 'なし'}`,
    );
    if (!plan.rotate) return 0;
    if (dryRun) {
      log('--dry-run なので、トークンを作らずに終わる');
      return 0;
    }
    rotate(plan);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`失敗: ${message}`);
    if (!dryRun) reportFailure(message);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
