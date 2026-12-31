#!/usr/bin/env node
//
// まだ公開していない提案(本番の proposals の status が screening か implementing)を、
// ルールの単位で 1 行ずつ JSON で出す。大富豪判断アプリ(scripts/decision-inbox-app)が読む。
//
// 使い方:
//   node scripts/factory-board.mjs
//
// 本番へは prod-db-read.mjs と同じ経路(許可したテーブルだけを読む SELECT を、
// `fly ssh console` で本番の SQLite に流す)で問い合わせる。1 回に 15 秒ほどかかる。
// `fly` は FLY_BIN、なければ /opt/homebrew/bin/fly、なければ PATH から探す
// (大富豪判断アプリから呼ぶと PATH が短いため)。
//
// 出力: { "asOf": "<ISO 時刻>", "rows": [ ... ], "rules": [ ... ] }。rules は、この checkout の
// packages/rules にあるルールの名前と説明(「既存のルールと重複」の相手を見せるため)。失敗したら標準エラーに 1 行出し、
// 終了コード 1 で終わる。提案の名前と本文は利用者が書いた文字列なので、表示する側はデータとして扱う。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRemoteScript, loadAllowedTables } from './prod-db-read.mjs';

const APP = 'daifugo-together';

export const BOARD_SQL = `SELECT
  p.proposal_number AS number,
  p.id AS proposalId,
  p.name AS name,
  p.body AS body,
  p.status AS status,
  p.created_at AS createdAt,
  p.status_changed_at AS statusChangedAt,
  j.id AS jobId,
  j.phase AS phase,
  j.pr_number AS pr,
  j.rule_id AS ruleId,
  j.error_code AS errorCode,
  j.updated_at AS jobUpdatedAt,
  (SELECT group_concat(r.id) FROM judgement_reconciliations r
     WHERE r.proposal_id = p.id) AS reconciliationIds,
  (SELECT group_concat(c.id) FROM proposal_checks c
     WHERE c.proposal_id = p.id) AS checkIds,
  (SELECT group_concat(a.id) FROM judgements a
     WHERE a.proposal_id = p.id) AS judgementIds,
  (SELECT r.outcome FROM judgement_reconciliations r
     WHERE r.proposal_id = p.id ORDER BY r.id DESC LIMIT 1) AS latestOutcome
FROM proposals p
LEFT JOIN pipeline_jobs j ON j.proposal_id = p.id
WHERE p.status IN ('screening', 'implementing')
ORDER BY p.created_at ASC`;

function flyBinary() {
  if (process.env.FLY_BIN) return process.env.FLY_BIN;
  return existsSync('/opt/homebrew/bin/fly') ? '/opt/homebrew/bin/fly' : 'fly';
}

function idList(value) {
  return String(value ?? '')
    .split(',')
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
}

export function normalizeRows(rows) {
  return rows.map((row) => ({
    ...row,
    reconciliationIds: idList(row.reconciliationIds),
    checkIds: idList(row.checkIds),
    judgementIds: idList(row.judgementIds),
  }));
}

/** この checkout にあるルールの、利用者に見える名前と説明。 */
export function loadRules(
  directory = fileURLToPath(new URL('../packages/rules', import.meta.url)),
) {
  return readdirSync(directory)
    .filter((name) => /^r\d{4}-/.test(name))
    .sort()
    .map((name) => join(directory, name, 'meta.json'))
    .filter((path) => existsSync(path))
    .map((path) => {
      const { ruleId, name, description } = JSON.parse(
        readFileSync(path, 'utf8'),
      );
      return { ruleId, name, description };
    });
}

function main() {
  const script = buildRemoteScript({
    sql: BOARD_SQL,
    allowedTables: loadAllowedTables(),
  });
  const result = spawnSync(
    flyBinary(),
    ['ssh', 'console', '--app', APP, '-C', 'node --input-type=module'],
    { input: script, encoding: 'utf8', timeout: 60000 },
  );
  if (result.error || result.status !== 0) {
    const reason = result.error
      ? result.error.message
      : (result.stderr || '').trim().split('\n').pop();
    process.stderr.write(`ERROR 本番を読めませんでした: ${reason}\n`);
    process.exitCode = 1;
    return;
  }
  const start = result.stdout.indexOf('{');
  let parsed;
  try {
    parsed = JSON.parse(result.stdout.slice(start));
  } catch {
    process.stderr.write('ERROR 本番の応答を JSON として読めませんでした\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    JSON.stringify({
      asOf: new Date().toISOString(),
      rows: normalizeRows(parsed.rows ?? []),
      rules: loadRules(),
    }) + '\n',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
