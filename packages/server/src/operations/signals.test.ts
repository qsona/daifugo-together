import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SqlitePersistence } from '../persistence.js';
import { jstDates } from './signals-repository.js';
import { FactorySignalsService, versionFromImageRef } from './signals.js';

const instances: Array<{
  directory: string;
  raw: Database.Database;
  persistence: SqlitePersistence;
}> = [];

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.raw.close();
    instance.persistence.close();
    rmSync(instance.directory, { recursive: true, force: true });
  }
});

const HOUR = 60 * 60 * 1_000;
// 2026-12-03 12:00 JST
const NOW = Date.UTC(2026, 11, 3, 3);
// 2026-12-02 10:00 JST
const YESTERDAY = Date.UTC(2026, 11, 2, 1);
// 2026-11-20 (期間の外)
const LONG_AGO = Date.UTC(2026, 10, 20, 1);

const SECRET_TEXT = [
  '秘密の表示名',
  'secret-user-token-000000000001',
  'secret-user-token-000000000002',
  'google-sub-secret',
  '提案の秘密の名前',
  '提案の秘密の本文',
  'user-secret-1',
  'seat-secret-member',
];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'daifugo-signals-'));
  const path = join(directory, 'signals.sqlite');
  const persistence = new SqlitePersistence(path);
  const raw = new Database(path);
  instances.push({ directory, raw, persistence });

  const user = raw.prepare(
    `INSERT INTO users (
       user_id, user_token, display_name, google_sub, registered_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  user.run(
    'user-secret-1',
    'secret-user-token-000000000001',
    '秘密の表示名',
    'google-sub-secret',
    NOW - HOUR,
    YESTERDAY,
  );
  user.run(
    'user-2',
    'secret-user-token-000000000002',
    'ゲスト',
    null,
    null,
    NOW - 2 * HOUR,
  );
  user.run(
    'user-3',
    'token-3-000000000000000003',
    'ゲスト3',
    null,
    null,
    LONG_AGO,
  );

  const proposal = raw.prepare(
    `INSERT INTO proposals (
       id, proposal_number, author_id, kind, prefecture_code, name, body,
       status, reason_code, reason_text, rule_id, attempt_count, content_hash,
       created_at, status_changed_at, updated_at
     ) VALUES (?, ?, 'user-secret-1', 'original', NULL, ?, ?, ?, NULL, NULL,
               NULL, 0, ?, ?, ?, ?)`,
  );
  const addProposal = (
    id: string,
    number: number,
    status: string,
    createdAt: number,
  ) =>
    proposal.run(
      id,
      number,
      `提案の秘密の名前${String(number)}`,
      `提案の秘密の本文${String(number)}`,
      status,
      `hash-${id}`,
      createdAt,
      createdAt,
      createdAt,
    );
  addProposal('p-old-screening', 1, 'screening', LONG_AGO);
  addProposal('p-screening', 2, 'screening', NOW - HOUR);
  addProposal('p-queued', 3, 'implementing', YESTERDAY);
  addProposal('p-pr', 4, 'implementing', YESTERDAY);
  addProposal('p-released', 5, 'released', LONG_AGO);
  addProposal('p-rejected', 6, 'rejected', NOW - HOUR);

  const job = raw.prepare(
    `INSERT INTO pipeline_jobs (
       proposal_id, phase, attempt, ci_rerun, rule_id, slug, created_at,
       updated_at
     ) VALUES (?, ?, 1, 0, ?, ?, ?, ?)`,
  );
  job.run('p-queued', 'queued', 'r0003-q', 'q', YESTERDAY, YESTERDAY);
  job.run('p-pr', 'pr_open', 'r0004-p', 'p', NOW - 5 * HOUR, NOW - HOUR);

  const rule = raw.prepare(
    `INSERT INTO rules (
       id, slug, name, description, kind, prefecture, proposal_id, status,
       disabled_reason, created_at, updated_at
     ) VALUES (?, ?, ?, '説明', 'original', NULL, ?, ?, ?, ?, ?)`,
  );
  rule.run(
    'r0005-a',
    'a',
    '公開ルールA',
    'p-released',
    'disabled',
    'auto_incident',
    LONG_AGO,
    NOW - HOUR,
  );
  const incident = raw.prepare(
    `INSERT INTO rule_incidents (rule_id, set_id, type, detail, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  incident.run(
    'r0005-a',
    'set-1',
    'exception',
    'beforePlay: exception',
    NOW - 3 * HOUR,
  );
  incident.run(
    'r0005-a',
    'set-2',
    'exception',
    'beforePlay: exception',
    NOW - 2 * HOUR,
  );
  incident.run(
    'r0005-a',
    'set-2',
    'invalid_effect',
    'afterPlay: {"reason":"seat-secret-member"}',
    NOW - HOUR,
  );
  incident.run('r0005-a', 'set-0', 'exception', 'old', LONG_AGO);

  const set = raw.prepare(
    `INSERT INTO game_sets (
       id, room_id, started_at, ended_at, games_played, completion, standings
     ) VALUES (?, 'room', ?, ?, ?, ?, '[]')`,
  );
  set.run('set-a', YESTERDAY, YESTERDAY + HOUR, 3, 'completed');
  set.run('set-b', NOW - 2 * HOUR, NOW - HOUR, 1, 'drained');
  set.run('set-c', NOW - HOUR, null, 0, null);

  return { persistence, raw };
}

describe('工場の信号', () => {
  it('規模と異常を、日ごとと現在の件数で返し、個人の情報と提案の本文を含めない', () => {
    const { persistence } = fixture();
    const stats = vi.fn(() => ({
      proposals: 0,
      byOutcome: {} as never,
      mismatchRate: null,
      confirmedWithoutReconciliation: { since: null, count: 0 },
    }));
    const service = new FactorySignalsService(persistence.signals, {
      now: () => NOW,
      version: 'abc1234',
      reconciliationStats: stats,
    });
    const result = service.signals(new URLSearchParams('days=3'));
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    const body = result.body;

    expect(body.version).toBe('abc1234');
    expect(body.generatedAt).toBe(NOW);
    expect(body.range.dates).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
    ]);
    expect(body.users).toEqual({ registered: 1, anonymous: 2 });
    expect(body.proposals).toEqual({
      total: 6,
      byStatus: {
        screening: 2,
        implementing: 2,
        released: 1,
        rejected: 1,
        failed: 0,
      },
    });
    expect(body.queues.screening).toEqual({
      count: 2,
      oldestAgeMs: NOW - LONG_AGO,
    });
    expect(body.queues.jobs).toEqual({
      queued: { count: 1, oldestAgeMs: NOW - YESTERDAY },
      implementing: { count: 0, oldestAgeMs: null },
      pr_open: { count: 1, oldestAgeMs: 5 * HOUR },
      merged: { count: 0, oldestAgeMs: null },
    });
    expect(body.rules.byStatus).toEqual({ active: 0, disabled: 1, removed: 0 });
    expect(body.rules.disabledByReason).toEqual({
      manual: 0,
      auto_incident: 1,
      rollback: 0,
      pending_enable: 0,
    });
    expect(body.rules.incidents).toEqual([
      {
        ruleId: 'r0005-a',
        total: 3,
        sets: 2,
        byType: { exception: 2, invalid_effect: 1, load_failure: 0 },
      },
    ]);
    expect(body.rules.autoDisabled).toEqual([
      {
        ruleId: 'r0005-a',
        name: '公開ルールA',
        disabledAt: NOW - HOUR,
        incidentCount: 4,
        lastIncident: {
          source: 'latest',
          type: 'invalid_effect',
          hook: 'afterPlay',
          createdAt: NOW - HOUR,
        },
      },
    ]);
    expect(body.ruleDisableAlerts).toEqual({ pending: 0, failed: 0 });
    expect(body.daily).toEqual([
      {
        date: '2026-12-01',
        users: { created: 0, registered: 0 },
        sets: { started: 0, completed: 0, partial: 0 },
        proposals: { submitted: 0 },
        ruleIncidents: 0,
        reconciliations: {
          match_approve: 0,
          match_reject: 0,
          match_card: 0,
          match_extension: 0,
          mismatch: 0,
        },
      },
      {
        date: '2026-12-02',
        users: { created: 1, registered: 0 },
        sets: { started: 1, completed: 1, partial: 0 },
        proposals: { submitted: 2 },
        ruleIncidents: 0,
        reconciliations: {
          match_approve: 0,
          match_reject: 0,
          match_card: 0,
          match_extension: 0,
          mismatch: 0,
        },
      },
      {
        date: '2026-12-03',
        users: { created: 1, registered: 1 },
        sets: { started: 2, completed: 0, partial: 1 },
        proposals: { submitted: 2 },
        ruleIncidents: 3,
        reconciliations: {
          match_approve: 0,
          match_reject: 0,
          match_card: 0,
          match_extension: 0,
          mismatch: 0,
        },
      },
    ]);
    expect(stats).toHaveBeenCalledOnce();

    const serialized = JSON.stringify(body);
    for (const secret of SECRET_TEXT) {
      expect({ secret, found: serialized.includes(secret) }).toEqual({
        secret,
        found: false,
      });
    }
  });

  it('期間は 1〜31 日。既定は 7 日', () => {
    const { persistence } = fixture();
    const service = new FactorySignalsService(persistence.signals, {
      now: () => NOW,
    });
    const defaults = service.signals(new URLSearchParams());
    expect(defaults.status).toBe(200);
    if (defaults.status === 200) {
      expect(defaults.body.range.dates).toHaveLength(7);
      expect(defaults.body.version).toBeNull();
      expect(defaults.body.reconciliationStats).toBeNull();
    }
    for (const days of ['0', '32', '-1', '1.5', 'abc', '']) {
      expect(service.signals(new URLSearchParams({ days }))).toEqual({
        status: 400,
        body: { error: 'invalid_days' },
      });
    }
    expect(service.signals(new URLSearchParams('days=31')).status).toBe(200);
  });

  it('M-5・M-9: 引き金になった例外の記録があればそれを返し、未送信と打ち切りの通知の件数を返す', () => {
    const { persistence, raw } = fixture();
    // 無効化の引き金は set-2 の exception (最新の例外は invalid_effect)。
    const trigger = raw
      .prepare(
        "SELECT id FROM rule_incidents WHERE set_id = 'set-2' AND type = 'exception'",
      )
      .get() as { id: number };
    const alert = raw.prepare(
      `INSERT INTO rule_disable_alerts (
         rule_id, rule_name, incident_id, incident_type, incident_hook,
         incident_count, disabled_at, status, attempts, created_at
       ) VALUES (?, '公開ルールA', ?, 'exception', 'beforePlay', 2, ?, ?, ?, ?)`,
    );
    alert.run('r0005-a', trigger.id, NOW - HOUR, 'failed', 20, NOW - HOUR);
    alert.run('r0005-a', trigger.id, NOW - 9 * HOUR, 'pending', 1, NOW);
    alert.run('r0005-a', trigger.id, NOW - 8 * HOUR, 'pending', 1, NOW);
    alert.run('r0005-a', trigger.id, NOW - 7 * HOUR, 'sent', 1, NOW);
    const service = new FactorySignalsService(persistence.signals, {
      now: () => NOW,
    });
    const result = service.signals(new URLSearchParams('days=1'));
    if (result.status !== 200) throw new Error('signals failed');
    expect(result.body.rules.autoDisabled[0]?.lastIncident).toEqual({
      source: 'trigger',
      type: 'exception',
      hook: 'beforePlay',
      createdAt: NOW - 2 * HOUR,
    });
    expect(result.body.ruleDisableAlerts).toEqual({ pending: 2, failed: 1 });
  });

  it('M-1: 30 秒のあいだは結果を使い回し、DB を読まない', () => {
    const { persistence } = fixture();
    let now = NOW;
    const snapshot = vi.spyOn(persistence.signals, 'snapshot');
    const stats = vi.fn(() => ({
      proposals: 0,
      byOutcome: {} as never,
      mismatchRate: null,
      confirmedWithoutReconciliation: { since: null, count: 0 },
    }));
    const service = new FactorySignalsService(persistence.signals, {
      now: () => now,
      reconciliationStats: stats,
    });
    const first = service.signals(new URLSearchParams('days=3'));
    now += 29_999;
    const second = service.signals(new URLSearchParams('days=3'));
    expect(second).toEqual(first);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(stats).toHaveBeenCalledOnce();
    // 期間が違えば別に集計する。
    service.signals(new URLSearchParams('days=1'));
    expect(snapshot).toHaveBeenCalledTimes(2);
    now += 1;
    const third = service.signals(new URLSearchParams('days=3'));
    expect(snapshot).toHaveBeenCalledTimes(3);
    if (third.status === 200) expect(third.body.generatedAt).toBe(now);
  });

  it('日本時間の日付で区切る', () => {
    // 2026-12-01 23:30 JST から 2026-12-02 00:30 JST
    expect(
      jstDates(Date.UTC(2026, 11, 1, 14, 30), Date.UTC(2026, 11, 1, 15, 30)),
    ).toEqual(['2026-12-01', '2026-12-02']);
  });
});

describe('動いているサーバーの版', () => {
  it('Fly の image の参照から、commit の SHA だけを取り出す', () => {
    const sha = 'a'.repeat(40);
    expect(versionFromImageRef(`registry.fly.io/daifugo-together:${sha}`)).toBe(
      sha,
    );
    expect(
      versionFromImageRef(
        `registry.fly.io/daifugo-together:${sha}@sha256:${'b'.repeat(64)}`,
      ),
    ).toBe(sha);
    expect(
      versionFromImageRef('registry.fly.io/daifugo-together:deployment-01ABC'),
    ).toBeNull();
    expect(versionFromImageRef(undefined)).toBeNull();
    expect(versionFromImageRef('')).toBeNull();
  });
});
