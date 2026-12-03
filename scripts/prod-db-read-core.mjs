// Read-only query runner for the production SQLite database.
//
// This file is sent verbatim to the production machine by
// scripts/prod-db-read.mjs, so it must not import anything: the caller passes
// the better-sqlite3 constructor in.
//
// A query runs only if all of these hold:
// - the database is opened read-only and with `query_only`, so nothing can be written;
// - the SQL is exactly one statement that returns rows (`stmt.reader`) and does not write (`stmt.readonly`);
// - every table or index that SQLite's own query plan (EXPLAIN) opens belongs to an allowed table;
// - the plan uses no virtual table (this rules out `pragma_*` table functions and similar).

const TABLE_OPENING_OPCODES = new Set(['OpenRead', 'ReopenIdx']);
const FORBIDDEN_OPCODES = new Set(['VOpen', 'VFilter', 'OpenWrite', 'VUpdate']);

export function checkQueryPlan(planRows, schemaRows, allowedTables) {
  const allowed = new Set(allowedTables);
  const byRootPage = new Map();
  for (const row of schemaRows) {
    if (row.rootpage) byRootPage.set(Number(row.rootpage), row);
  }
  for (const row of planRows) {
    if (FORBIDDEN_OPCODES.has(row.opcode)) {
      throw new Error(`この操作は使えません(${row.opcode})。`);
    }
    if (!TABLE_OPENING_OPCODES.has(row.opcode)) continue;
    if (Number(row.p3) !== 0) {
      throw new Error('main 以外のデータベースは読めません。');
    }
    const entry = byRootPage.get(Number(row.p2));
    if (!entry) {
      throw new Error(
        `読む対象を特定できません(root page ${String(row.p2)})。`,
      );
    }
    if (!allowed.has(entry.tbl_name)) {
      throw new Error(
        `テーブル ${entry.tbl_name} は読めません(許可リストにない)。`,
      );
    }
  }
}

export function runReadOnlyQuery({
  Database,
  databasePath,
  sql,
  allowedTables,
  rowLimit = 500,
}) {
  const db = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    db.pragma('query_only = ON');
    // prepare() accepts exactly one statement and throws on more.
    const statement = db.prepare(sql);
    if (!statement.reader || !statement.readonly) {
      throw new Error(
        '行を返す読み取りの文(SELECT / WITH)だけを実行できます。',
      );
    }
    const schemaRows = db
      .prepare('SELECT name, tbl_name, rootpage FROM sqlite_schema')
      .all();
    const planRows = db.prepare(`EXPLAIN ${sql}`).all();
    checkQueryPlan(planRows, schemaRows, allowedTables);
    const rows = [];
    for (const row of statement.iterate()) {
      if (rows.length >= rowLimit) {
        return { rows, truncated: true };
      }
      rows.push(row);
    }
    return { rows, truncated: false };
  } finally {
    db.close();
  }
}
