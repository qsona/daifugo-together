import type Database from 'better-sqlite3';

import { incidentHook } from '../rules/repository.js';

/**
 * 工場が読む信号の集計。返すのは件数・時刻・ルールの ID と公開名だけで、
 * 利用者を特定できる情報 (表示名、メール、user_id、トークン) と提案の本文・名前は
 * 返さない。日ごとの集計は、既存の運用の集計 (operations/repository.ts) と同じく
 * 日本時間の日付で区切る。
 */

const JST_DATE = (column: string): string =>
  `date(${column} / 1000, 'unixepoch', '+9 hours')`;

const PROPOSAL_STATUSES = [
  'screening',
  'implementing',
  'released',
  'rejected',
  'failed',
] as const;
const OPEN_JOB_PHASES = [
  'queued',
  'implementing',
  'pr_open',
  'merged',
] as const;
const RULE_STATUSES = ['active', 'disabled', 'removed'] as const;
const RULE_DISABLED_REASONS = [
  'manual',
  'auto_incident',
  'rollback',
  'pending_enable',
] as const;
const INCIDENT_TYPES = ['exception', 'invalid_effect', 'load_failure'] as const;
const RECONCILIATION_OUTCOMES = [
  'match_approve',
  'match_reject',
  'match_card',
  'match_extension',
  'mismatch',
] as const;

export interface QueueSignal {
  count: number;
  /** いちばん古いものの、作成からの経過時間 (ミリ秒)。なければ null。 */
  oldestAgeMs: number | null;
}

export interface SignalDailyRow {
  date: string;
  users: { created: number; registered: number };
  sets: { started: number; completed: number; partial: number };
  proposals: { submitted: number };
  ruleIncidents: number;
  reconciliations: Record<(typeof RECONCILIATION_OUTCOMES)[number], number>;
}

export interface FactorySignalSnapshot {
  range: { since: number; until: number; dates: string[] };
  users: { registered: number; anonymous: number };
  proposals: {
    total: number;
    byStatus: Record<(typeof PROPOSAL_STATUSES)[number], number>;
  };
  queues: {
    /** 審査待ち (提案の状態が screening)。 */
    screening: QueueSignal;
    /** 実装待ち・実装中・PR 待ち・有効化待ち (pipeline_jobs の phase)。 */
    jobs: Record<(typeof OPEN_JOB_PHASES)[number], QueueSignal>;
  };
  rules: {
    byStatus: Record<(typeof RULE_STATUSES)[number], number>;
    disabledByReason: Record<(typeof RULE_DISABLED_REASONS)[number], number>;
    /** 期間内の、ルールごとの例外の件数。 */
    incidents: Array<{
      ruleId: string;
      total: number;
      sets: number;
      byType: Record<(typeof INCIDENT_TYPES)[number], number>;
    }>;
    /** いま自動で無効になっているルール (disabled_reason = auto_incident)。 */
    autoDisabled: Array<{
      ruleId: string;
      name: string;
      disabledAt: number;
      incidentCount: number;
      /**
       * 無効化の引き金になった例外 (source = trigger。通知の記録
       * rule_disable_alerts に残っているとき)。記録がなければ (通知先が未設定の
       * あいだの無効化など)、そのルールの最新の例外 (source = latest)。
       */
      lastIncident: {
        source: 'trigger' | 'latest';
        type: string;
        /** 例外が出たフックの名前。詳細の本文は返さない。 */
        hook: string | null;
        createdAt: number;
      } | null;
    }>;
  };
  /** 自動無効化の通知の、未送信 (送り直し待ち) と打ち切り (上限まで失敗) の件数。 */
  ruleDisableAlerts: { pending: number; failed: number };
  daily: SignalDailyRow[];
}

function zero<const T extends readonly string[]>(
  keys: T,
): Record<T[number], number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<
    T[number],
    number
  >;
}

/** [since, until) にかかる日本時間の日付 (YYYY-MM-DD) を古い順に並べる。 */
export function jstDates(since: number, until: number): string[] {
  const offset = 9 * 60 * 60 * 1_000;
  const day = 24 * 60 * 60 * 1_000;
  const dates: string[] = [];
  for (
    let cursor = Math.floor((since + offset) / day) * day;
    cursor < until + offset;
    cursor += day
  ) {
    dates.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return dates;
}

export class SignalsRepository {
  readonly #sqlite: Database.Database;

  constructor(sqlite: Database.Database) {
    this.#sqlite = sqlite;
  }

  snapshot(since: number, until: number, now: number): FactorySignalSnapshot {
    if (
      !Number.isSafeInteger(since) ||
      !Number.isSafeInteger(until) ||
      since < 0 ||
      until <= since
    ) {
      throw new Error('signals require a valid [since, until) range');
    }
    const dates = jstDates(since, until);
    const daily = new Map<string, SignalDailyRow>(
      dates.map((date) => [
        date,
        {
          date,
          users: { created: 0, registered: 0 },
          sets: { started: 0, completed: 0, partial: 0 },
          proposals: { submitted: 0 },
          ruleIncidents: 0,
          reconciliations: zero(RECONCILIATION_OUTCOMES),
        },
      ]),
    );
    const eachDay = (
      sql: string,
      apply: (row: SignalDailyRow, value: Record<string, unknown>) => void,
    ): void => {
      for (const value of this.#sqlite.prepare(sql).all(since, until) as Array<
        Record<string, unknown>
      >) {
        const row = daily.get(String(value.date));
        if (row) apply(row, value);
      }
    };
    eachDay(
      `SELECT ${JST_DATE('created_at')} AS date, COUNT(*) AS count
       FROM users WHERE created_at >= ? AND created_at < ? GROUP BY date`,
      (row, value) => {
        row.users.created = Number(value.count);
      },
    );
    eachDay(
      `SELECT ${JST_DATE('registered_at')} AS date, COUNT(*) AS count
       FROM users WHERE registered_at >= ? AND registered_at < ? GROUP BY date`,
      (row, value) => {
        row.users.registered = Number(value.count);
      },
    );
    eachDay(
      `SELECT ${JST_DATE('started_at')} AS date, COUNT(*) AS count
       FROM game_sets WHERE started_at >= ? AND started_at < ? GROUP BY date`,
      (row, value) => {
        row.sets.started = Number(value.count);
      },
    );
    // 完走・中断の区切りは既存の activity / metrics と同じ (3 ゲーム以上で完走)。
    eachDay(
      `SELECT ${JST_DATE('ended_at')} AS date,
         SUM(CASE WHEN games_played >= 3 THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN games_played < 3 THEN 1 ELSE 0 END) AS partial
       FROM game_sets WHERE ended_at >= ? AND ended_at < ? GROUP BY date`,
      (row, value) => {
        row.sets.completed = Number(value.completed);
        row.sets.partial = Number(value.partial);
      },
    );
    eachDay(
      `SELECT ${JST_DATE('created_at')} AS date, COUNT(*) AS count
       FROM proposals WHERE created_at >= ? AND created_at < ? GROUP BY date`,
      (row, value) => {
        row.proposals.submitted = Number(value.count);
      },
    );
    eachDay(
      `SELECT ${JST_DATE('created_at')} AS date, COUNT(*) AS count
       FROM rule_incidents WHERE created_at >= ? AND created_at < ?
       GROUP BY date`,
      (row, value) => {
        row.ruleIncidents = Number(value.count);
      },
    );
    eachDay(
      `SELECT ${JST_DATE('created_at')} AS date, outcome, COUNT(*) AS count
       FROM judgement_reconciliations
       WHERE created_at >= ? AND created_at < ?
       GROUP BY date, outcome`,
      (row, value) => {
        const outcome = String(value.outcome);
        if (outcome in row.reconciliations) {
          row.reconciliations[
            outcome as (typeof RECONCILIATION_OUTCOMES)[number]
          ] = Number(value.count);
        }
      },
    );

    const users = this.#sqlite
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN google_sub IS NOT NULL THEN 1 ELSE 0 END), 0)
             AS registered,
           COALESCE(SUM(CASE WHEN google_sub IS NULL THEN 1 ELSE 0 END), 0)
             AS anonymous
         FROM users`,
      )
      .get() as { registered: number; anonymous: number };

    const proposalsByStatus = zero(PROPOSAL_STATUSES);
    for (const row of this.#sqlite
      .prepare(
        'SELECT status, COUNT(*) AS count FROM proposals GROUP BY status',
      )
      .all() as Array<{ status: string; count: number }>) {
      if (row.status in proposalsByStatus) {
        proposalsByStatus[row.status as (typeof PROPOSAL_STATUSES)[number]] =
          row.count;
      }
    }

    const age = (oldest: number | null): number | null =>
      oldest === null ? null : Math.max(0, now - oldest);
    const screening = this.#sqlite
      .prepare(
        `SELECT COUNT(*) AS count, MIN(created_at) AS oldest
         FROM proposals WHERE status = 'screening'`,
      )
      .get() as { count: number; oldest: number | null };
    const jobs = Object.fromEntries(
      OPEN_JOB_PHASES.map((phase) => [phase, { count: 0, oldestAgeMs: null }]),
    ) as Record<(typeof OPEN_JOB_PHASES)[number], QueueSignal>;
    for (const row of this.#sqlite
      .prepare(
        `SELECT phase, COUNT(*) AS count, MIN(created_at) AS oldest
         FROM pipeline_jobs
         WHERE phase IN ('queued', 'implementing', 'pr_open', 'merged')
         GROUP BY phase`,
      )
      .all() as Array<{ phase: string; count: number; oldest: number }>) {
      if (row.phase in jobs) {
        jobs[row.phase as (typeof OPEN_JOB_PHASES)[number]] = {
          count: row.count,
          oldestAgeMs: age(row.oldest),
        };
      }
    }

    const rulesByStatus = zero(RULE_STATUSES);
    const disabledByReason = zero(RULE_DISABLED_REASONS);
    for (const row of this.#sqlite
      .prepare(
        `SELECT status, disabled_reason AS reason, COUNT(*) AS count
         FROM rules GROUP BY status, disabled_reason`,
      )
      .all() as Array<{
      status: string;
      reason: string | null;
      count: number;
    }>) {
      if (row.status in rulesByStatus) {
        rulesByStatus[row.status as (typeof RULE_STATUSES)[number]] +=
          row.count;
      }
      if (row.reason !== null && row.reason in disabledByReason) {
        disabledByReason[
          row.reason as (typeof RULE_DISABLED_REASONS)[number]
        ] += row.count;
      }
    }

    const incidents = new Map<
      string,
      FactorySignalSnapshot['rules']['incidents'][number]
    >();
    for (const row of this.#sqlite
      .prepare(
        `SELECT rule_id, type, COUNT(*) AS count
         FROM rule_incidents WHERE created_at >= ? AND created_at < ?
         GROUP BY rule_id, type`,
      )
      .all(since, until) as Array<{
      rule_id: string;
      type: string;
      count: number;
    }>) {
      const entry = incidents.get(row.rule_id) ?? {
        ruleId: row.rule_id,
        total: 0,
        sets: 0,
        byType: zero(INCIDENT_TYPES),
      };
      entry.total += row.count;
      if (row.type in entry.byType) {
        entry.byType[row.type as (typeof INCIDENT_TYPES)[number]] += row.count;
      }
      incidents.set(row.rule_id, entry);
    }
    for (const row of this.#sqlite
      .prepare(
        `SELECT rule_id, COUNT(DISTINCT set_id) AS sets
         FROM rule_incidents WHERE created_at >= ? AND created_at < ?
         GROUP BY rule_id`,
      )
      .all(since, until) as Array<{ rule_id: string; sets: number }>) {
      const entry = incidents.get(row.rule_id);
      if (entry) entry.sets = row.sets;
    }

    const autoDisabled = (
      this.#sqlite
        .prepare(
          `SELECT r.id, r.name, r.updated_at,
             (SELECT COUNT(*) FROM rule_incidents i WHERE i.rule_id = r.id)
               AS incident_count,
             (SELECT i.id FROM rule_incidents i WHERE i.rule_id = r.id
               ORDER BY i.created_at DESC, i.id DESC LIMIT 1) AS last_incident_id,
             (SELECT a.incident_id FROM rule_disable_alerts a
               WHERE a.rule_id = r.id AND a.disabled_at = r.updated_at
               ORDER BY a.id DESC LIMIT 1) AS trigger_incident_id
           FROM rules r
           WHERE r.status = 'disabled' AND r.disabled_reason = 'auto_incident'
           ORDER BY r.updated_at DESC, r.id ASC`,
        )
        .all() as Array<{
        id: string;
        name: string;
        updated_at: number;
        incident_count: number;
        last_incident_id: number | null;
        trigger_incident_id: number | null;
      }>
    ).map((row) => {
      const incident = (id: number | null) =>
        id === null
          ? undefined
          : (this.#sqlite
              .prepare(
                'SELECT type, detail, created_at FROM rule_incidents WHERE id = ?',
              )
              .get(id) as
              | { type: string; detail: string | null; created_at: number }
              | undefined);
      const trigger = incident(row.trigger_incident_id);
      const last = trigger ?? incident(row.last_incident_id);
      const source: 'trigger' | 'latest' = trigger ? 'trigger' : 'latest';
      return {
        ruleId: row.id,
        name: row.name,
        disabledAt: row.updated_at,
        incidentCount: row.incident_count,
        lastIncident: last
          ? {
              source,
              type: last.type,
              hook: incidentHook(last.detail),
              createdAt: last.created_at,
            }
          : null,
      };
    });

    const ruleDisableAlerts = { pending: 0, failed: 0 };
    for (const row of this.#sqlite
      .prepare(
        `SELECT status, COUNT(*) AS count FROM rule_disable_alerts
         WHERE status IN ('pending', 'failed') GROUP BY status`,
      )
      .all() as Array<{ status: 'pending' | 'failed'; count: number }>) {
      ruleDisableAlerts[row.status] = row.count;
    }

    return {
      range: { since, until, dates },
      users: { registered: users.registered, anonymous: users.anonymous },
      proposals: {
        total: Object.values(proposalsByStatus).reduce(
          (sum, count) => sum + count,
          0,
        ),
        byStatus: proposalsByStatus,
      },
      queues: {
        screening: {
          count: screening.count,
          oldestAgeMs: age(screening.oldest),
        },
        jobs,
      },
      rules: {
        byStatus: rulesByStatus,
        disabledByReason,
        incidents: [...incidents.values()].sort(
          (left, right) =>
            right.total - left.total || left.ruleId.localeCompare(right.ruleId),
        ),
        autoDisabled,
      },
      ruleDisableAlerts,
      daily: dates.map((date) => daily.get(date)!),
    };
  }
}
