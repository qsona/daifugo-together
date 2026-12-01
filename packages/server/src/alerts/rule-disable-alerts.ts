import type Database from 'better-sqlite3';

import type { StoredRule, StoredRuleIncident } from '../rules/repository.js';

/**
 * ルールの自動無効化を開発者へ知らせる (CX-04 の残件)。
 *
 * 無効化と同じトランザクションで「未送信」の行を残し (outbox)、コミットのあとで送る。
 * 送れたら「送信済み」にする。送れなければ未送信のまま残し、次の送信の機会
 * (次の自動無効化、起動時、一定の間隔) に送り直す。通知の失敗は無効化を妨げない。
 *
 * 通知先が設定されていなければ、この仕組みは作られない (行も残さず、外へも送らない)。
 */

export const RULE_DISABLE_ALERT_MAX_ATTEMPTS = 20;

export type RuleDisableAlertStatus = 'pending' | 'sent' | 'failed';

export interface StoredRuleDisableAlert {
  id: number;
  ruleId: string;
  ruleName: string;
  incidentId: number;
  incidentType: string;
  incidentDetail: string | null;
  incidentCount: number;
  disabledAt: number;
  status: RuleDisableAlertStatus;
  attempts: number;
  lastError: string | null;
  sentAt: number | null;
  createdAt: number;
}

type AlertRow = {
  id: number;
  rule_id: string;
  rule_name: string;
  incident_id: number;
  incident_type: string;
  incident_detail: string | null;
  incident_count: number;
  disabled_at: number;
  status: RuleDisableAlertStatus;
  attempts: number;
  last_error: string | null;
  sent_at: number | null;
  created_at: number;
};

function storedAlert(row: AlertRow): StoredRuleDisableAlert {
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    incidentId: row.incident_id,
    incidentType: row.incident_type,
    incidentDetail: row.incident_detail,
    incidentCount: row.incident_count,
    disabledAt: row.disabled_at,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

export class RuleDisableAlertRepository {
  readonly #sqlite: Database.Database;

  constructor(sqlite: Database.Database) {
    this.#sqlite = sqlite;
    // 追加だけ。古い版のサーバーはこの表を読まない。
    this.#sqlite.exec(`
      CREATE TABLE IF NOT EXISTS rule_disable_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id TEXT NOT NULL,
        rule_name TEXT NOT NULL,
        incident_id INTEGER NOT NULL,
        incident_type TEXT NOT NULL,
        incident_detail TEXT,
        incident_count INTEGER NOT NULL,
        disabled_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sent', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        sent_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (rule_id, disabled_at)
      );
      CREATE INDEX IF NOT EXISTS idx_rule_disable_alerts_status
        ON rule_disable_alerts(status, id);
    `);
  }

  /**
   * 1 回の自動無効化につき 1 行。同じ無効化 (ルールと無効にした時刻) を 2 度入れない。
   * 例外の件数は、この時点のルールの例外の総数を写しておく。
   */
  enqueue(input: {
    rule: StoredRule;
    incident: StoredRuleIncident;
    now: number;
  }): StoredRuleDisableAlert | null {
    const count = (
      this.#sqlite
        .prepare(
          'SELECT COUNT(*) AS value FROM rule_incidents WHERE rule_id = ?',
        )
        .get(input.rule.id) as { value: number }
    ).value;
    const inserted = this.#sqlite
      .prepare(
        `INSERT OR IGNORE INTO rule_disable_alerts (
           rule_id, rule_name, incident_id, incident_type, incident_detail,
           incident_count, disabled_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.rule.id,
        input.rule.name,
        input.incident.id,
        input.incident.type,
        input.incident.detail?.slice(0, 200) ?? null,
        count,
        input.rule.updatedAt,
        input.now,
      );
    if (inserted.changes === 0) return null;
    return this.get(Number(inserted.lastInsertRowid));
  }

  get(id: number): StoredRuleDisableAlert | null {
    const row = this.#sqlite
      .prepare('SELECT * FROM rule_disable_alerts WHERE id = ?')
      .get(id) as AlertRow | undefined;
    return row ? storedAlert(row) : null;
  }

  pending(limit = 20): StoredRuleDisableAlert[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM rule_disable_alerts WHERE status = 'pending'
           ORDER BY id ASC LIMIT ?`,
        )
        .all(limit) as AlertRow[]
    ).map(storedAlert);
  }

  markSent(id: number, now: number): void {
    this.#sqlite
      .prepare(
        `UPDATE rule_disable_alerts
         SET status = 'sent', attempts = attempts + 1, sent_at = ?,
             last_error = NULL
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, id);
  }

  markAttemptFailed(id: number, error: string, maxAttempts: number): void {
    this.#sqlite
      .prepare(
        `UPDATE rule_disable_alerts
         SET attempts = attempts + 1, last_error = ?,
             status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE status END
         WHERE id = ? AND status = 'pending'`,
      )
      .run(error.slice(0, 100), maxAttempts, id);
  }
}

export class RuleAlertSendError extends Error {
  /** ログに出してよい固定の符号 (http_404、timeout、network など)。 */
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'RuleAlertSendError';
    this.code = code;
  }
}

export type RuleDisableAlertSender = (
  alert: StoredRuleDisableAlert,
) => Promise<void>;

const DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
]);

/**
 * 通知先の URL を確かめる。https の Discord の webhook でなければ null。
 * 値そのものは返り値以外に出さない (ログにも例外の文言にも入れない)。
 */
export function parseDiscordWebhookUrl(value: string | undefined): URL | null {
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    !DISCORD_HOSTS.has(url.hostname) ||
    !url.pathname.startsWith('/api/webhooks/')
  ) {
    return null;
  }
  return url;
}

function jstTimestamp(milliseconds: number): string {
  return `${new Date(milliseconds + 9 * 60 * 60 * 1_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ')} JST`;
}

const INCIDENT_TYPE_LABELS: Record<string, string> = {
  exception: '例外',
  invalid_effect: '不正な効果',
  load_failure: '読み込みの失敗',
};

/** 開発者向けの通知の本文。利用者を特定できる情報は入れない。 */
export function ruleDisableAlertMessage(alert: StoredRuleDisableAlert): string {
  const name = alert.ruleName.replace(/[`\r\n]/gu, ' ').slice(0, 100);
  const type = INCIDENT_TYPE_LABELS[alert.incidentType] ?? alert.incidentType;
  const detail = alert.incidentDetail
    ? ` (${alert.incidentDetail.replace(/[`\r\n]/gu, ' ').slice(0, 200)})`
    : '';
  return [
    '**ルールが自動で無効になりました**',
    `ルール: ${alert.ruleId} ${name}`,
    `理由: ${type}${detail}`,
    `例外の件数: ${String(alert.incidentCount)}`,
    `時刻: ${jstTimestamp(alert.disabledAt)}`,
  ].join('\n');
}

export function createDiscordWebhookSender(
  url: URL,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): RuleDisableAlertSender {
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return async (alert) => {
    let response: Response;
    try {
      response = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content: ruleDisableAlertMessage(alert),
          // ルールの名前は利用者の提案に由来するので、メンションを効かせない。
          allowed_mentions: { parse: [] },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new RuleAlertSendError(
        error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'network',
      );
    }
    if (!response.ok) {
      throw new RuleAlertSendError(`http_${String(response.status)}`);
    }
  };
}

export class RuleDisableAlerter {
  readonly #repository: RuleDisableAlertRepository;
  readonly #send: RuleDisableAlertSender;
  readonly #now: () => number;
  readonly #maxAttempts: number;
  readonly #onError: (event: string, fields: Record<string, unknown>) => void;
  #flushing: Promise<void> | null = null;
  #again = false;

  constructor(
    repository: RuleDisableAlertRepository,
    send: RuleDisableAlertSender,
    options: {
      now?: () => number;
      maxAttempts?: number;
      onError?: (event: string, fields: Record<string, unknown>) => void;
    } = {},
  ) {
    this.#repository = repository;
    this.#send = send;
    this.#now = options.now ?? Date.now;
    this.#maxAttempts = options.maxAttempts ?? RULE_DISABLE_ALERT_MAX_ATTEMPTS;
    this.#onError = options.onError ?? (() => undefined);
  }

  /**
   * 自動無効化のトランザクションの中から呼ぶ。未送信の行を残すだけで、送らない。
   * 例外を外へ出さない (通知の失敗で無効化を巻き戻さない)。
   */
  record(rule: StoredRule, incident: StoredRuleIncident): void {
    try {
      this.#repository.enqueue({ rule, incident, now: this.#now() });
    } catch (error) {
      this.#onError('rule_alert_enqueue_failed', {
        ruleId: rule.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * 未送信の行を送る。同時に 1 本だけ走らせる。走っている間に呼ばれたら、
   * 終わったあとでもう 1 周する。
   */
  flush(): Promise<void> {
    if (this.#flushing) {
      this.#again = true;
      return this.#flushing;
    }
    this.#flushing = (async () => {
      try {
        do {
          this.#again = false;
          await this.#sendPending();
        } while (this.#again);
      } finally {
        this.#flushing = null;
      }
    })();
    return this.#flushing;
  }

  async #sendPending(): Promise<void> {
    let alerts: StoredRuleDisableAlert[];
    try {
      alerts = this.#repository.pending();
    } catch {
      this.#onError('rule_alert_read_failed', {});
      return;
    }
    for (const alert of alerts) {
      try {
        await this.#send(alert);
      } catch (error) {
        const code =
          error instanceof RuleAlertSendError ? error.code : 'send_failed';
        try {
          this.#repository.markAttemptFailed(alert.id, code, this.#maxAttempts);
        } catch {
          // 記録できなくても、次の機会に送り直すだけ。
        }
        this.#onError('rule_alert_send_failed', {
          alertId: alert.id,
          ruleId: alert.ruleId,
          code,
          attempts: alert.attempts + 1,
        });
        continue;
      }
      try {
        this.#repository.markSent(alert.id, this.#now());
      } catch {
        this.#onError('rule_alert_mark_failed', { alertId: alert.id });
      }
    }
  }
}
