import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runReadOnlyQuery } from './prod-db-read-core.mjs';
import { buildRemoteScript, loadAllowedTables } from './prod-db-read.mjs';

const serverPackage = resolve('packages/server/package.json');
const Database = createRequire(serverPackage)('better-sqlite3') as new (
  path: string,
  options?: { readonly?: boolean },
) => {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): { all(): unknown[] };
};

let directory: string;
let databasePath: string;
const allowedTables = ['rules', 'proposals'];

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'prod-db-read-'));
  databasePath = join(directory, 'test.sqlite');
  const db = new Database(databasePath);
  db.exec(`
    CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE proposals (id TEXT PRIMARY KEY, author_id TEXT, status TEXT);
    CREATE INDEX proposals_status ON proposals(status);
    CREATE TABLE users (user_id TEXT PRIMARY KEY, user_token TEXT);
    INSERT INTO rules VALUES ('r1', '8切り'), ('r2', '革命'), ('r3', '階段');
    INSERT INTO proposals VALUES ('p1', 'u1', 'screening'), ('p2', 'u1', 'approved');
    INSERT INTO users VALUES ('u1', 'secret-token');
  `);
  db.close();
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function run(sql: string, rowLimit?: number) {
  return runReadOnlyQuery({
    Database,
    databasePath,
    sql,
    allowedTables,
    rowLimit,
  });
}

describe('runReadOnlyQuery', () => {
  it('許可したテーブルの SELECT を実行する', () => {
    expect(run('SELECT name FROM rules ORDER BY id').rows).toEqual([
      { name: '8切り' },
      { name: '革命' },
      { name: '階段' },
    ]);
  });

  it('許可したテーブルの索引を使う問い合わせも通す', () => {
    expect(
      run("SELECT count(*) AS n FROM proposals WHERE status = 'screening'")
        .rows,
    ).toEqual([{ n: 1 }]);
  });

  it.each([
    ['直接の参照', 'SELECT * FROM users'],
    [
      'JOIN',
      'SELECT p.id, u.user_token FROM proposals p JOIN users u ON u.user_id = p.author_id',
    ],
    [
      '副問い合わせ',
      'SELECT id FROM proposals WHERE author_id IN (SELECT user_id FROM users)',
    ],
    ['CTE', 'WITH t AS (SELECT * FROM users) SELECT * FROM t'],
    ['スキーマ表', 'SELECT sql FROM sqlite_schema'],
  ])('許可していないテーブルを読む問い合わせを拒否する(%s)', (_, sql) => {
    expect(() => run(sql)).toThrow();
  });

  it('仮想テーブル(pragma 関数)を拒否する', () => {
    expect(() => run("SELECT * FROM pragma_table_info('users')")).toThrow(
      /VOpen|VFilter/u,
    );
  });

  it.each([
    "DELETE FROM rules WHERE id = 'r1'",
    "UPDATE rules SET name = 'x'",
    "INSERT INTO rules VALUES ('r9', 'x')",
    'DROP TABLE rules',
    "ATTACH DATABASE ':memory:' AS other",
    'PRAGMA user_version = 1',
  ])('書き込みと読み取り以外の文を拒否する: %s', (sql) => {
    expect(() => run(sql)).toThrow();
    expect(run('SELECT count(*) AS n FROM rules').rows).toEqual([{ n: 3 }]);
  });

  it('複数の文を拒否する', () => {
    expect(() => run('SELECT 1; DELETE FROM rules')).toThrow();
  });

  it('行数の上限で打ち切り、打ち切ったことを返す', () => {
    expect(run('SELECT id FROM rules ORDER BY id', 2)).toEqual({
      rows: [{ id: 'r1' }, { id: 'r2' }],
      truncated: true,
    });
  });
});

describe('buildRemoteScript', () => {
  it('本番へ送るスクリプトが単体の ESM として動き、拒否は終了コード 1 になる', () => {
    const localize = (script: string) =>
      script
        .replace(
          '"/app/packages/server/package.json"',
          JSON.stringify(serverPackage),
        )
        .replace('"/data/daifugo.sqlite"', JSON.stringify(databasePath));
    const ok = spawnSync('node', ['--input-type=module'], {
      input: localize(
        buildRemoteScript({
          sql: 'SELECT id FROM rules ORDER BY id',
          allowedTables,
        }),
      ),
      encoding: 'utf8',
    });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      rows: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
      truncated: false,
    });

    const denied = spawnSync('node', ['--input-type=module'], {
      input: localize(
        buildRemoteScript({ sql: 'SELECT * FROM users', allowedTables }),
      ),
      encoding: 'utf8',
    });
    expect(denied.status).toBe(1);
    expect(denied.stdout).toBe('');
    expect(denied.stderr).toContain('users');
  });

  it('許可リストに users と push_subscriptions を含めない', () => {
    const tables = loadAllowedTables();
    expect(tables).not.toContain('users');
    expect(tables).not.toContain('push_subscriptions');
  });
});
