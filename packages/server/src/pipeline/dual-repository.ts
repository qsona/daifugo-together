import type Database from 'better-sqlite3';

import type { DetectionResult, LlmVerdict } from '../injection/detector.js';
import type {
  ExtensionNeeded,
  JudgementVerdict,
  RejectCategory,
  RuleScaffoldMeta,
  RuleSpecification,
} from './repository.js';

/**
 * 審査の判定を出す側。codex の判定は既存の proposal_checks (E6) と
 * judgements (decided_by='ai', CX-01) に残る。side_judgements に記録するのは
 * それ以外の側 (いまは claude だけ) である。
 */
export const JUDGEMENT_SIDES = ['codex', 'claude'] as const;
export type JudgementSide = (typeof JUDGEMENT_SIDES)[number];
export const SIDE_TABLE_SIDES = ['claude'] as const;
export type SideTableSide = (typeof SIDE_TABLE_SIDES)[number];

export const RECONCILIATION_OUTCOMES = [
  'match_approve',
  'match_reject',
  'match_card',
  'match_extension',
  'mismatch',
] as const;
export type ReconciliationOutcome = (typeof RECONCILIATION_OUTCOMES)[number];

export const RECONCILIATION_DIFFERENCES = [
  'verdict',
  'reject_category',
  'card',
  'extension',
  'needs_review',
  'e6',
] as const;
export type ReconciliationDifference =
  (typeof RECONCILIATION_DIFFERENCES)[number];

export interface SideCxJudgement {
  verdict: JudgementVerdict;
  rejectCategory: RejectCategory | null;
  rejectSubtype: string | null;
  reasonForUser: string | null;
  reasonInternal: string;
  spec: RuleSpecification | null;
  scaffoldMeta: RuleScaffoldMeta | null;
  extensionNeeded: ExtensionNeeded | null;
  confidence: number;
  latencyMs: number;
}

export interface SideJudgementInput {
  proposalId: string;
  side: SideTableSide;
  runId: string;
  model: string;
  promptVersion: string;
  e6: {
    llmVerdict: LlmVerdict;
    reason: string;
    evidence: string | null;
    evidenceVerified: boolean;
    finalVerdict: DetectionResult['finalVerdict'];
    /** finalizeDetection が人の確認を求めた (静的な層だけで遮断した等)。 */
    reviewFlag: boolean;
    latencyMs: number;
  };
  /** E6 の最終判定が pass のときだけ持つ。遮断なら null。 */
  cx01: SideCxJudgement | null;
  createdAt: number;
}

export interface StoredSideJudgement extends SideJudgementInput {
  id: number;
}

export interface ReconciliationInput {
  proposalId: string;
  codexCheckId: number;
  codexJudgementId: number | null;
  claudeJudgementId: number;
  /** 両側が CX-01 まで進んだときのプロンプトの版。E6 で遮断した側があれば null。 */
  promptVersion: string | null;
  outcome: ReconciliationOutcome;
  differences: ReconciliationDifference[];
  autoConfirm: boolean;
  createdAt: number;
}

export interface StoredReconciliation extends ReconciliationInput {
  id: number;
  appliedJudgementId: number | null;
  applyError: string | null;
  appliedAt: number | null;
}

type SideJudgementRow = {
  id: number;
  proposal_id: string;
  side: SideTableSide;
  run_id: string;
  model: string;
  prompt_version: string;
  e6_llm_verdict: LlmVerdict;
  e6_reason: string;
  e6_evidence: string | null;
  e6_evidence_verified: number;
  e6_final_verdict: DetectionResult['finalVerdict'];
  e6_review_flag: number;
  e6_latency_ms: number;
  verdict: JudgementVerdict | null;
  reject_category: RejectCategory | null;
  reject_subtype: string | null;
  reason_for_user: string | null;
  reason_internal: string | null;
  spec_json: string | null;
  scaffold_meta_json: string | null;
  extension_needed_json: string | null;
  confidence: number | null;
  latency_ms: number | null;
  created_at: number;
};

type ReconciliationRow = {
  id: number;
  proposal_id: string;
  codex_check_id: number;
  codex_judgement_id: number | null;
  claude_judgement_id: number;
  prompt_version: string | null;
  outcome: ReconciliationOutcome;
  differences_json: string;
  auto_confirm: number;
  applied_judgement_id: number | null;
  apply_error: string | null;
  applied_at: number | null;
  created_at: number;
};

function json<T>(value: string | null): T | null {
  return value === null ? null : (JSON.parse(value) as T);
}

function storedSideJudgement(row: SideJudgementRow): StoredSideJudgement {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    side: row.side,
    runId: row.run_id,
    model: row.model,
    promptVersion: row.prompt_version,
    e6: {
      llmVerdict: row.e6_llm_verdict,
      reason: row.e6_reason,
      evidence: row.e6_evidence,
      evidenceVerified: row.e6_evidence_verified === 1,
      finalVerdict: row.e6_final_verdict,
      reviewFlag: row.e6_review_flag === 1,
      latencyMs: row.e6_latency_ms,
    },
    cx01:
      row.verdict === null
        ? null
        : {
            verdict: row.verdict,
            rejectCategory: row.reject_category,
            rejectSubtype: row.reject_subtype,
            reasonForUser: row.reason_for_user,
            reasonInternal: row.reason_internal ?? '',
            spec: json<RuleSpecification>(row.spec_json),
            scaffoldMeta: json<RuleScaffoldMeta>(row.scaffold_meta_json),
            extensionNeeded: json<ExtensionNeeded>(row.extension_needed_json),
            confidence: row.confidence ?? 0,
            latencyMs: row.latency_ms ?? 0,
          },
    createdAt: row.created_at,
  };
}

function storedReconciliation(row: ReconciliationRow): StoredReconciliation {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    codexCheckId: row.codex_check_id,
    codexJudgementId: row.codex_judgement_id,
    claudeJudgementId: row.claude_judgement_id,
    promptVersion: row.prompt_version,
    outcome: row.outcome,
    differences: JSON.parse(row.differences_json) as ReconciliationDifference[],
    autoConfirm: row.auto_confirm === 1,
    appliedJudgementId: row.applied_judgement_id,
    applyError: row.apply_error,
    appliedAt: row.applied_at,
    createdAt: row.created_at,
  };
}

/**
 * 2 ベンダーの審査の記録 (追加の表だけ)。既存の judgements の行の意味は変えない。
 * 古い版のサーバーはこれらの表を読まないので、戻しても既存の流れは壊れない。
 */
export class DualJudgementRepository {
  readonly #sqlite: Database.Database;

  constructor(sqlite: Database.Database) {
    this.#sqlite = sqlite;
    this.#sqlite.exec(`
      CREATE TABLE IF NOT EXISTS side_judgements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_id TEXT NOT NULL REFERENCES proposals(id),
        side TEXT NOT NULL CHECK (side IN ('codex', 'claude')),
        run_id TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        e6_llm_verdict TEXT NOT NULL
          CHECK (e6_llm_verdict IN ('clean', 'suspicious', 'injection')),
        e6_reason TEXT NOT NULL,
        e6_evidence TEXT,
        e6_evidence_verified INTEGER NOT NULL
          CHECK (e6_evidence_verified IN (0, 1)),
        e6_final_verdict TEXT NOT NULL
          CHECK (e6_final_verdict IN ('pass', 'block_soft', 'block_card')),
        e6_review_flag INTEGER NOT NULL CHECK (e6_review_flag IN (0, 1)),
        e6_latency_ms INTEGER NOT NULL,
        verdict TEXT
          CHECK (
            verdict IS NULL OR verdict IN ('approve', 'reject', 'needs_review')
          ),
        reject_category TEXT,
        reject_subtype TEXT,
        reason_for_user TEXT,
        reason_internal TEXT,
        spec_json TEXT,
        scaffold_meta_json TEXT,
        extension_needed_json TEXT,
        confidence REAL,
        latency_ms INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (proposal_id, side, run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_side_judgements_proposal
        ON side_judgements(proposal_id, side, id DESC);

      CREATE TABLE IF NOT EXISTS judgement_reconciliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_id TEXT NOT NULL REFERENCES proposals(id),
        codex_check_id INTEGER NOT NULL REFERENCES proposal_checks(id),
        codex_judgement_id INTEGER REFERENCES judgements(id),
        claude_judgement_id INTEGER NOT NULL REFERENCES side_judgements(id),
        prompt_version TEXT,
        outcome TEXT NOT NULL
          CHECK (
            outcome IN (
              'match_approve', 'match_reject', 'match_card',
              'match_extension', 'mismatch'
            )
          ),
        differences_json TEXT NOT NULL,
        auto_confirm INTEGER NOT NULL CHECK (auto_confirm IN (0, 1)),
        applied_judgement_id INTEGER REFERENCES judgements(id),
        apply_error TEXT,
        applied_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_judgement_reconciliations_pair
        ON judgement_reconciliations(
          proposal_id, codex_check_id, COALESCE(codex_judgement_id, 0),
          claude_judgement_id
        );
      CREATE INDEX IF NOT EXISTS idx_judgement_reconciliations_outcome
        ON judgement_reconciliations(outcome, id DESC);
    `);
  }

  insertSideJudgement(input: SideJudgementInput): StoredSideJudgement {
    const cx = input.cx01;
    const inserted = this.#sqlite
      .prepare(
        `INSERT INTO side_judgements (
           proposal_id, side, run_id, model, prompt_version,
           e6_llm_verdict, e6_reason, e6_evidence, e6_evidence_verified,
           e6_final_verdict, e6_review_flag, e6_latency_ms,
           verdict, reject_category, reject_subtype, reason_for_user,
           reason_internal, spec_json, scaffold_meta_json,
           extension_needed_json, confidence, latency_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.proposalId,
        input.side,
        input.runId,
        input.model,
        input.promptVersion,
        input.e6.llmVerdict,
        input.e6.reason,
        input.e6.evidence,
        Number(input.e6.evidenceVerified),
        input.e6.finalVerdict,
        Number(input.e6.reviewFlag),
        input.e6.latencyMs,
        cx?.verdict ?? null,
        cx?.rejectCategory ?? null,
        cx?.rejectSubtype ?? null,
        cx?.reasonForUser ?? null,
        cx?.reasonInternal ?? null,
        cx?.spec ? JSON.stringify(cx.spec) : null,
        cx?.scaffoldMeta ? JSON.stringify(cx.scaffoldMeta) : null,
        cx?.extensionNeeded ? JSON.stringify(cx.extensionNeeded) : null,
        cx?.confidence ?? null,
        cx?.latencyMs ?? null,
        input.createdAt,
      );
    return this.sideJudgement(Number(inserted.lastInsertRowid))!;
  }

  sideJudgement(id: number): StoredSideJudgement | null {
    const row = this.#sqlite
      .prepare('SELECT * FROM side_judgements WHERE id = ?')
      .get(id) as SideJudgementRow | undefined;
    return row ? storedSideJudgement(row) : null;
  }

  sideJudgementForRun(
    proposalId: string,
    side: SideTableSide,
    runId: string,
  ): StoredSideJudgement | null {
    const row = this.#sqlite
      .prepare(
        `SELECT * FROM side_judgements
         WHERE proposal_id = ? AND side = ? AND run_id = ?`,
      )
      .get(proposalId, side, runId) as SideJudgementRow | undefined;
    return row ? storedSideJudgement(row) : null;
  }

  /** afterId より新しい (再審査に戻した後の) 最新の記録。 */
  latestSideJudgement(
    proposalId: string,
    side: SideTableSide,
    afterId = 0,
  ): StoredSideJudgement | null {
    const row = this.#sqlite
      .prepare(
        `SELECT * FROM side_judgements
         WHERE proposal_id = ? AND side = ? AND id > ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(proposalId, side, afterId) as SideJudgementRow | undefined;
    return row ? storedSideJudgement(row) : null;
  }

  maxSideJudgementId(proposalId: string): number {
    return (
      this.#sqlite
        .prepare(
          'SELECT COALESCE(MAX(id), 0) AS value FROM side_judgements WHERE proposal_id = ?',
        )
        .get(proposalId) as { value: number }
    ).value;
  }

  reconciliationFor(
    proposalId: string,
    codexCheckId: number,
    codexJudgementId: number | null,
    claudeJudgementId: number,
  ): StoredReconciliation | null {
    const row = this.#sqlite
      .prepare(
        `SELECT * FROM judgement_reconciliations
         WHERE proposal_id = ? AND codex_check_id = ?
           AND COALESCE(codex_judgement_id, 0) = ?
           AND claude_judgement_id = ?`,
      )
      .get(
        proposalId,
        codexCheckId,
        codexJudgementId ?? 0,
        claudeJudgementId,
      ) as ReconciliationRow | undefined;
    return row ? storedReconciliation(row) : null;
  }

  insertReconciliation(input: ReconciliationInput): StoredReconciliation {
    const inserted = this.#sqlite
      .prepare(
        `INSERT INTO judgement_reconciliations (
           proposal_id, codex_check_id, codex_judgement_id, claude_judgement_id,
           prompt_version, outcome, differences_json, auto_confirm, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.proposalId,
        input.codexCheckId,
        input.codexJudgementId,
        input.claudeJudgementId,
        input.promptVersion,
        input.outcome,
        JSON.stringify(input.differences),
        Number(input.autoConfirm),
        input.createdAt,
      );
    return this.reconciliation(Number(inserted.lastInsertRowid))!;
  }

  markApplied(
    id: number,
    result: { judgementId: number } | { error: string },
    now: number,
  ): StoredReconciliation {
    this.#sqlite
      .prepare(
        `UPDATE judgement_reconciliations
         SET applied_judgement_id = ?, apply_error = ?, applied_at = ?
         WHERE id = ?`,
      )
      .run(
        'judgementId' in result ? result.judgementId : null,
        'error' in result ? result.error : null,
        now,
        id,
      );
    return this.reconciliation(id)!;
  }

  reconciliation(id: number): StoredReconciliation | null {
    const row = this.#sqlite
      .prepare('SELECT * FROM judgement_reconciliations WHERE id = ?')
      .get(id) as ReconciliationRow | undefined;
    return row ? storedReconciliation(row) : null;
  }

  reconciliations(
    outcome: ReconciliationOutcome | null,
    limit: number,
  ): StoredReconciliation[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM judgement_reconciliations
           WHERE (? IS NULL OR outcome = ?)
           ORDER BY id DESC LIMIT ?`,
        )
        .all(outcome, outcome, limit) as ReconciliationRow[]
    ).map(storedReconciliation);
  }

  /** 最初に side_judgements へ記録された時刻。記録がなければ null。 */
  firstSideJudgementAt(): number | null {
    return (
      this.#sqlite
        .prepare('SELECT MIN(created_at) AS value FROM side_judgements')
        .get() as { value: number | null }
    ).value;
  }

  /**
   * since 以降に確定 (自動・開発者) されたのに、照合の行が 1 つもない提案の数。
   * 影運転の評価で、照合の前に確定された分の漏れを数える。
   */
  confirmedWithoutReconciliation(since: number): number {
    return (
      this.#sqlite
        .prepare(
          `SELECT COUNT(DISTINCT j.proposal_id) AS value
           FROM judgements j
           WHERE j.decided_by = 'developer'
             AND (j.source_check_id IS NOT NULL OR j.source_judgement_id IS NOT NULL)
             AND j.created_at >= ?
             AND NOT EXISTS (
               SELECT 1 FROM judgement_reconciliations r
               WHERE r.proposal_id = j.proposal_id
             )`,
        )
        .get(since) as { value: number }
    ).value;
  }

  /** 提案ごとの最新の照合だけ (版の繰り上げで照合し直した分を二重に数えない)。 */
  latestReconciliationPerProposal(): StoredReconciliation[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM judgement_reconciliations r
           WHERE r.id = (
             SELECT MAX(r2.id) FROM judgement_reconciliations r2
             WHERE r2.proposal_id = r.proposal_id
           )
           ORDER BY r.id ASC`,
        )
        .all() as ReconciliationRow[]
    ).map(storedReconciliation);
  }
}
