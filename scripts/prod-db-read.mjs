#!/usr/bin/env node
//
// 本番 SQLite を読み取り専用で問い合わせる。
//
// 使い方:
//   node scripts/prod-db-read.mjs "SELECT status, count(*) AS n FROM proposals GROUP BY status"
//   node scripts/prod-db-read.mjs --file query.sql
//   node scripts/prod-db-read.mjs --dry-run "SELECT ..."   本番へ送るスクリプトを表示するだけ
//
// 読めるのは scripts/prod-db-read-tables.json に並べたテーブルだけ。判定は本番の
// SQLite 自身の実行計画(EXPLAIN)で行い、許可していないテーブル・書き込み・複数の文・
// 仮想テーブルを含む問い合わせは、実行する前に拒否する。結果は最大 500 行の JSON。
//
// 本番へは `fly ssh console --app daifugo-together -C "node --input-type=module"` に
// スクリプトを標準入力で渡す。

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const APP = 'daifugo-together';
const DATABASE_PATH = '/data/daifugo.sqlite';
const SERVER_PACKAGE = '/app/packages/server/package.json';

export function loadAllowedTables() {
  const config = JSON.parse(
    readFileSync(join(here, 'prod-db-read-tables.json'), 'utf8'),
  );
  if (
    !Array.isArray(config.tables) ||
    config.tables.some((table) => typeof table !== 'string')
  ) {
    throw new Error(
      'prod-db-read-tables.json の tables は文字列の配列にしてください。',
    );
  }
  return config.tables;
}

export function buildRemoteScript({ sql, allowedTables, rowLimit = 500 }) {
  const core = readFileSync(join(here, 'prod-db-read-core.mjs'), 'utf8');
  const input = JSON.stringify({ sql, allowedTables, rowLimit });
  return `${core}
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(SERVER_PACKAGE)});
const Database = require('better-sqlite3');
const input = ${input};
try {
  const result = runReadOnlyQuery({ Database, databasePath: ${JSON.stringify(DATABASE_PATH)}, ...input });
  process.stdout.write(JSON.stringify(result, null, 2) + '\\n');
} catch (error) {
  process.stderr.write('拒否または失敗: ' + (error instanceof Error ? error.message : String(error)) + '\\n');
  process.exitCode = 1;
}
`;
}

function parseArgs(argv) {
  let dryRun = false;
  let file;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--file') file = argv[(i += 1)];
    else rest.push(arg);
  }
  const sql = file ? readFileSync(file, 'utf8') : rest.join(' ');
  if (!sql.trim()) {
    throw new Error('SQL を引数か --file で渡してください。');
  }
  return { dryRun, sql: sql.trim() };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { dryRun, sql } = parseArgs(process.argv.slice(2));
  const script = buildRemoteScript({ sql, allowedTables: loadAllowedTables() });
  if (dryRun) {
    process.stdout.write(script);
  } else {
    const result = spawnSync(
      'fly',
      ['ssh', 'console', '--app', APP, '-C', 'node --input-type=module'],
      { input: script, stdio: ['pipe', 'inherit', 'inherit'] },
    );
    process.exitCode = result.status ?? 1;
  }
}
