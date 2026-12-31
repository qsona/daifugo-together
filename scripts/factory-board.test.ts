import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BOARD_SQL, loadRules, normalizeRows } from './factory-board.mjs';
import { runReadOnlyQuery } from './prod-db-read-core.mjs';
import { loadAllowedTables } from './prod-db-read.mjs';

const Database = createRequire(resolve('packages/server/package.json'))(
  'better-sqlite3',
) as new (path: string) => { exec(sql: string): void; close(): void };

let directory: string;
let databasePath: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-board-'));
  databasePath = join(directory, 'test.sqlite');
  const db = new Database(databasePath);
  db.exec(`
    CREATE TABLE proposals (id TEXT PRIMARY KEY, proposal_number INTEGER,
      name TEXT, body TEXT, status TEXT, created_at INTEGER, status_changed_at INTEGER);
    CREATE TABLE pipeline_jobs (id INTEGER PRIMARY KEY, proposal_id TEXT,
      phase TEXT, pr_number INTEGER, rule_id TEXT, error_code TEXT,
      updated_at INTEGER);
    CREATE TABLE judgement_reconciliations (id INTEGER PRIMARY KEY,
      proposal_id TEXT, outcome TEXT);
    CREATE TABLE proposal_checks (id INTEGER PRIMARY KEY, proposal_id TEXT);
    CREATE TABLE judgements (id INTEGER PRIMARY KEY, proposal_id TEXT);
    INSERT INTO proposal_checks VALUES (1, 'p1'), (2, 'p2'), (3, 'p3');
    INSERT INTO judgements VALUES (5, 'p1'), (8, 'p2'), (6, 'p2');
    INSERT INTO proposals VALUES
      ('p1', 1, '救急車', '9を2枚出すと
場が流れる', 'implementing', 10, 11),
      ('p2', 2, 'スペード返し', '打ち消せる', 'screening', 20, 21),
      ('p3', 3, '8切り', '8で流れる', 'released', 30, 31),
      ('p4', 4, '新しい提案', '本文', 'screening', 40, 41);
    INSERT INTO pipeline_jobs VALUES
      (34, 'p1', 'queued', NULL, 'r0040-ambulance', NULL, 12),
      (9, 'p3', 'done', 9, 'r0009-eight', NULL, 32);
    INSERT INTO judgement_reconciliations VALUES
      (2, 'p1', 'match_approve'),
      (1, 'p2', 'match_extension'),
      (7, 'p2', 'match_reject');
  `);
  db.close();
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('BOARD_SQL', () => {
  it('公開前の提案だけを、本文、ジョブと照合の番号、最新の照合の結果つきで返す', () => {
    const { rows } = runReadOnlyQuery({
      Database,
      databasePath,
      sql: BOARD_SQL,
      allowedTables: loadAllowedTables(),
    });
    const board = normalizeRows(rows);
    expect(board.map((row) => row.name)).toEqual([
      '救急車',
      'スペード返し',
      '新しい提案',
    ]);
    expect(board[0]).toMatchObject({
      number: 1,
      body: '9を2枚出すと\n場が流れる',
      jobId: 34,
      phase: 'queued',
      ruleId: 'r0040-ambulance',
      reconciliationIds: [2],
      latestOutcome: 'match_approve',
    });
    expect(board[1]).toMatchObject({
      jobId: null,
      reconciliationIds: [1, 7],
      checkIds: [2],
      judgementIds: [6, 8],
      latestOutcome: 'match_reject',
    });
    expect(board[2]).toMatchObject({
      reconciliationIds: [],
      checkIds: [],
      judgementIds: [],
      latestOutcome: null,
    });
  });
});

describe('loadRules', () => {
  it('main にあるルールの、名前と説明を返す', () => {
    const rules = loadRules();
    expect(rules.length).toBeGreaterThan(20);
    expect(rules[0]).toMatchObject({
      ruleId: 'r0001-eight-cut',
      name: '8切り',
    });
    expect(rules.every((rule) => rule.name && rule.description)).toBe(true);
  });
});
