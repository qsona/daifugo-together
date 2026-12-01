import { evaluateLocalL3 } from '../injection/local-screening.js';
import type {
  InjectionRepository,
  StoredProposalCheck,
  StoredProposalSignals,
} from '../injection/repository.js';
import type { ProposalRepository } from '../proposal/repository.js';
import {
  RECONCILIATION_OUTCOMES,
  SIDE_TABLE_SIDES,
  type DualJudgementRepository,
  type ReconciliationDifference,
  type ReconciliationOutcome,
  type SideCxJudgement,
  type SideTableSide,
  type StoredReconciliation,
  type StoredSideJudgement,
} from './dual-repository.js';
import type {
  PipelineRepository,
  ProposalReopening,
  RejectCategory,
  StoredJudgement,
} from './repository.js';
import {
  parseAiJudgement,
  type PipelineJudgementService,
  type PipelineMutationResult,
} from './service.js';

/** 自動確定で judgements に入る行の actor。decided_by は 'developer' のまま。 */
export const DUAL_JUDGEMENT_ACTOR = 'factory:dual-judgement';

type JsonObject = Record<string, unknown>;

/** 片側の判定を、照合に使う 4 点に要約したもの。 */
export interface SideView {
  stage: 'e6' | 'cx01';
  decision: 'approve' | 'reject' | 'needs_review' | 'extension';
  rejectCategory: RejectCategory | null;
  card: boolean;
  /** CX-01 まで進んだときのプロンプトの版。E6 で遮断なら null。 */
  promptVersion: string | null;
  /** E6 で遮断したときの、注入検査の中身。CX-01 まで進んだら null。 */
  e6: {
    finalVerdict: 'block_soft' | 'block_card';
    llmVerdict: string;
    reviewFlag: boolean;
  } | null;
}

export type ReconcileResult =
  | { status: 'reconciled'; reconciliation: StoredReconciliation }
  | {
      status: 'waiting';
      reason:
        | 'not_screening'
        | 'codex_missing'
        | 'claude_missing'
        | 'prompt_version_differs';
    };

export type SideJudgementResult =
  | {
      status: 'recorded' | 'already_recorded';
      judgement: StoredSideJudgement;
      reconcile: ReconcileResult;
    }
  | { status: 'not_found' }
  | { status: 'invalid'; error: string };

export type ReopenResult =
  | { status: 'reopened'; reopening: ProposalReopening }
  | { status: 'not_found' }
  | { status: 'conflict'; error: string }
  | { status: 'invalid'; error: string };

export interface PendingSideJudgement {
  proposal: {
    id: string;
    userId: string;
    kind: 'local' | 'original';
    prefectureCode: string | null;
    name: string;
    body: string;
  };
  signals: StoredProposalSignals;
  existingRules: Array<{ name: string; summary: string }>;
  /** この側の既存の記録の版 (版の繰り上げで再判定する場合)。なければ null。 */
  previousPromptVersion: string | null;
}

export interface ReconciliationResolution {
  judgementId: number;
  verdict: StoredJudgement['verdict'];
  rejectCategory: RejectCategory | null;
  actor: string | null;
  automatic: boolean;
  createdAt: number;
}

export interface ReconciliationDetail {
  reconciliation: StoredReconciliation;
  proposal: { id: string; name: string; body: string; status: string } | null;
  codex: {
    check: StoredProposalCheck | null;
    judgement: StoredJudgement | null;
    view: SideView | null;
  };
  claude: { judgement: StoredSideJudgement | null; view: SideView | null };
  /** 確定の行 (自動・開発者のどちらも)。未確定なら null。 */
  resolution: ReconciliationResolution | null;
}

export interface ReconciliationStats {
  /** 提案ごとの最新の照合だけを数える。 */
  proposals: number;
  byOutcome: Record<
    ReconciliationOutcome,
    {
      total: number;
      autoConfirmed: number;
      resolvedApprove: number;
      resolvedReject: number;
      unresolved: number;
    }
  >;
  /** ずれの割合 (mismatch / proposals)。照合がなければ null。 */
  mismatchRate: number | null;
}

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function nonempty(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
    ? value.trim()
    : null;
}

export function codexView(
  check: StoredProposalCheck,
  judgement: StoredJudgement | null,
): SideView | null {
  if (check.finalVerdict !== 'pass') {
    return {
      stage: 'e6',
      decision: 'reject',
      // 開発者が E6 の遮断を確定したときと同じ区分 (inappropriate / C1)。
      rejectCategory: 'inappropriate',
      card: check.finalVerdict === 'block_card',
      promptVersion: null,
      e6: {
        finalVerdict: check.finalVerdict,
        llmVerdict: check.llmVerdict,
        reviewFlag: check.reviewFlag,
      },
    };
  }
  if (!judgement) return null;
  return cxView(judgement, judgement.promptVersion);
}

export function sideView(judgement: StoredSideJudgement): SideView {
  if (judgement.e6.finalVerdict !== 'pass' || judgement.cx01 === null) {
    return {
      stage: 'e6',
      decision: 'reject',
      rejectCategory: 'inappropriate',
      card: judgement.e6.finalVerdict === 'block_card',
      promptVersion: null,
      e6: {
        finalVerdict:
          judgement.e6.finalVerdict === 'pass'
            ? 'block_soft'
            : judgement.e6.finalVerdict,
        llmVerdict: judgement.e6.llmVerdict,
        reviewFlag: judgement.e6.reviewFlag,
      },
    };
  }
  return cxView(judgement.cx01, judgement.promptVersion);
}

function cxView(
  judgement: Pick<
    SideCxJudgement,
    'verdict' | 'rejectCategory' | 'extensionNeeded'
  >,
  promptVersion: string | null,
): SideView {
  return {
    stage: 'cx01',
    decision:
      judgement.verdict === 'needs_review' && judgement.extensionNeeded
        ? 'extension'
        : judgement.verdict,
    rejectCategory:
      judgement.verdict === 'reject' ? judgement.rejectCategory : null,
    card: false,
    promptVersion,
    e6: null,
  };
}

/**
 * 2 つの判定を照合する。
 *
 * どちらかが E6 で遮断したときは、両側とも E6 で遮断し、最終判定と L3 の判定が
 * 同じで、どちらも人の確認を求めていない (reviewFlag=false) ときだけ一致とする。
 * 最終判定は同じ L0〜L2 から計算するので、静的な層 (L1 の hard パターン等) だけで
 * 決まる遮断は L3 が割れていても同じ値になる。最終判定だけを比べると、2 つの側が
 * 同じ判定を出していないのにカードが自動で出てしまう。
 *
 * CX-01 では拡張の一致を先に見る (拡張は needs_review で表すので、
 * 「needs_review ならずれ」を先に評価すると拡張の一致に届かない)。
 */
export function compareViews(
  codex: SideView,
  claude: SideView,
): { outcome: ReconciliationOutcome; differences: ReconciliationDifference[] } {
  if (codex.e6 !== null || claude.e6 !== null) {
    const agreed =
      codex.e6 !== null &&
      claude.e6 !== null &&
      codex.e6.finalVerdict === claude.e6.finalVerdict &&
      codex.e6.llmVerdict === claude.e6.llmVerdict &&
      !codex.e6.reviewFlag &&
      !claude.e6.reviewFlag;
    if (!agreed) {
      return {
        outcome: 'mismatch',
        differences: codex.card === claude.card ? ['e6'] : ['e6', 'card'],
      };
    }
    return {
      outcome: codex.card ? 'match_card' : 'match_reject',
      differences: [],
    };
  }
  if (codex.decision === 'extension' && claude.decision === 'extension') {
    return { outcome: 'match_extension', differences: [] };
  }
  const differences: ReconciliationDifference[] = [];
  if (codex.decision === 'needs_review' || claude.decision === 'needs_review') {
    differences.push('needs_review');
  }
  if ((codex.decision === 'extension') !== (claude.decision === 'extension')) {
    differences.push('extension');
  }
  if (differences.length === 0) {
    if (codex.decision !== claude.decision) differences.push('verdict');
    else if (codex.decision === 'reject') {
      if (codex.rejectCategory !== claude.rejectCategory) {
        differences.push('reject_category');
      }
      if (codex.card !== claude.card) differences.push('card');
    }
  }
  if (differences.length > 0) return { outcome: 'mismatch', differences };
  if (codex.decision === 'approve') {
    return { outcome: 'match_approve', differences };
  }
  return {
    outcome: codex.card ? 'match_card' : 'match_reject',
    differences,
  };
}

export interface DualJudgementServiceOptions {
  /** 一致したときに自動で確定するか。既定は「切」。毎回の照合で読み直す。 */
  autoConfirmEnabled?: () => boolean;
  now?: () => number;
}

/**
 * 2 ベンダーの審査の記録・照合・(設定が「入」のときの) 自動確定・再審査に戻す操作。
 *
 * codex の判定は既存の proposal_checks / judgements から読み、claude の判定は
 * side_judgements に記録する。一致かずれかはサーバーがここで決める。
 */
export class DualJudgementService {
  readonly #dual: DualJudgementRepository;
  readonly #pipeline: PipelineRepository;
  readonly #proposals: ProposalRepository;
  readonly #injection: InjectionRepository;
  readonly #judgements: Pick<
    PipelineJudgementService,
    'approveSpec' | 'confirmCxRejection' | 'confirmE6Rejection'
  >;
  readonly #autoConfirmEnabled: () => boolean;
  readonly #now: () => number;

  constructor(
    dual: DualJudgementRepository,
    pipeline: PipelineRepository,
    proposals: ProposalRepository,
    injection: InjectionRepository,
    judgements: Pick<
      PipelineJudgementService,
      'approveSpec' | 'confirmCxRejection' | 'confirmE6Rejection'
    >,
    options: DualJudgementServiceOptions = {},
  ) {
    this.#dual = dual;
    this.#pipeline = pipeline;
    this.#proposals = proposals;
    this.#injection = injection;
    this.#judgements = judgements;
    this.#autoConfirmEnabled = options.autoConfirmEnabled ?? (() => false);
    this.#now = options.now ?? Date.now;
  }

  autoConfirmEnabled(): boolean {
    return this.#autoConfirmEnabled();
  }

  #sideWatermark(proposalId: string): number {
    return (
      this.#pipeline.latestReopening(proposalId)?.sideJudgementWatermark ?? 0
    );
  }

  currentSideJudgement(
    proposalId: string,
    side: SideTableSide,
  ): StoredSideJudgement | null {
    return this.#dual.latestSideJudgement(
      proposalId,
      side,
      this.#sideWatermark(proposalId),
    );
  }

  /**
   * この側がまだ判定していない (または旧版の判定しかない) 審査待ちの提案。
   * codex の判定の有無には依存しない (claude が先に判定することが多い)。
   */
  pendingForSide(
    side: SideTableSide,
    currentPromptVersion?: string,
    limit = 100,
  ): PendingSideJudgement[] {
    const existingRules = this.#pipeline.existingRules();
    return this.#proposals
      .screeningForJudgment()
      .flatMap((proposal): PendingSideJudgement[] => {
        const signals = this.#injection.signalsForProposal(proposal.id);
        if (!signals) return [];
        const latest = this.currentSideJudgement(proposal.id, side);
        if (
          latest &&
          (currentPromptVersion === undefined ||
            latest.promptVersion === currentPromptVersion)
        ) {
          return [];
        }
        return [
          {
            proposal: {
              id: proposal.id,
              userId: proposal.authorId,
              kind: proposal.kind,
              prefectureCode: proposal.prefectureCode,
              name: proposal.name,
              body: proposal.body,
            },
            signals,
            existingRules,
            previousPromptVersion: latest?.promptVersion ?? null,
          },
        ];
      })
      .slice(0, limit);
  }

  /**
   * 判定した側を指定して記録する。入力:
   * `{ side, runId, model, promptVersion, e6: <L3 結果>, cx01: <CX-01 判定> | null }`。
   * E6 の最終判定は保存済みの L0〜L2 からサーバーが計算する。pass なら cx01 が必須、
   * 遮断なら cx01 は読まない。同じ側・同じ版の記録がすでにあれば、それを返す。
   */
  recordSide(proposalId: string, input: unknown): SideJudgementResult {
    const value = object(input);
    const side = value?.side;
    if (side === 'codex') {
      // codex の判定は既存の /check と /judge (record_ai) で記録する。
      return { status: 'invalid', error: 'codex_uses_existing_endpoints' };
    }
    if (!SIDE_TABLE_SIDES.includes(side as never)) {
      return { status: 'invalid', error: 'invalid_side' };
    }
    const sideName = side as SideTableSide;
    const runId = nonempty(value?.runId, 100);
    const model = nonempty(value?.model, 100);
    const promptVersion = nonempty(value?.promptVersion, 100);
    if (!runId || !model || !promptVersion) {
      return { status: 'invalid', error: 'invalid_side_metadata' };
    }
    const proposal = this.#proposals.findById(proposalId);
    const signals = this.#injection.signalsForProposal(proposalId);
    if (!proposal || proposal.status !== 'screening' || !signals) {
      return { status: 'not_found' };
    }
    const existingRun = this.#dual.sideJudgementForRun(
      proposalId,
      sideName,
      runId,
    );
    if (existingRun) {
      return {
        status: 'already_recorded',
        judgement: existingRun,
        reconcile: this.reconcile(proposalId),
      };
    }
    const e6Input = object(value?.e6);
    const e6 = e6Input ? evaluateLocalL3(signals, { model, ...e6Input }) : null;
    if (!e6) return { status: 'invalid', error: 'invalid_e6_result' };
    let cx01: SideCxJudgement | null = null;
    if (e6.result.finalVerdict === 'pass') {
      const cxInput = object(value?.cx01);
      const parsed = cxInput
        ? parseAiJudgement({ ...cxInput, model, promptVersion })
        : null;
      if (!parsed)
        return { status: 'invalid', error: 'invalid_cx01_judgement' };
      cx01 = {
        verdict: parsed.verdict,
        rejectCategory: parsed.rejectCategory,
        rejectSubtype: parsed.rejectSubtype,
        reasonForUser: parsed.reasonForUser,
        reasonInternal: parsed.reasonInternal,
        spec:
          parsed.spec === null
            ? null
            : {
                ...parsed.spec,
                source: {
                  kind: proposal.kind,
                  title: proposal.name,
                  body: proposal.body,
                },
              },
        scaffoldMeta: parsed.scaffoldMeta,
        extensionNeeded: parsed.extensionNeeded,
        confidence: parsed.confidence,
        latencyMs: parsed.latencyMs,
      };
    }
    // 同じ側が同じ版で記録し直しても、最初の記録を保つ (codex の record_ai と同じ)。
    const latest = this.currentSideJudgement(proposalId, sideName);
    if (latest && latest.promptVersion === promptVersion) {
      return {
        status: 'already_recorded',
        judgement: latest,
        reconcile: this.reconcile(proposalId),
      };
    }
    const judgement = this.#dual.insertSideJudgement({
      proposalId,
      side: sideName,
      runId,
      model,
      promptVersion,
      e6: {
        llmVerdict: e6.l3.verdict,
        reason: e6.l3.reason,
        evidence: e6.l3.evidence,
        evidenceVerified:
          e6.result.layers.llm?.verdict !== 'error' &&
          e6.result.layers.llm !== null &&
          e6.result.layers.llm.evidenceVerified,
        finalVerdict: e6.result.finalVerdict,
        reviewFlag: e6.result.reviewFlag,
        latencyMs: e6.l3.latencyMs,
      },
      cx01,
      createdAt: this.#now(),
    });
    return {
      status: 'recorded',
      judgement,
      reconcile: this.reconcile(proposalId),
    };
  }

  /**
   * 両側の判定が揃っていれば照合して記録する。何度呼んでも同じ組の照合は 1 行。
   * 自動確定は、照合の行を新しく作ったときに、設定が「入」で一致していた場合だけ
   * 行う (「切」の間に一致した分を、あとから「入」にしてもさかのぼって確定しない)。
   */
  reconcile(proposalId: string): ReconcileResult {
    const proposal = this.#proposals.findById(proposalId);
    if (!proposal || proposal.status !== 'screening') {
      return { status: 'waiting', reason: 'not_screening' };
    }
    const check = this.#injection.checkForProposal(proposalId);
    const codexJudgement =
      check?.finalVerdict === 'pass'
        ? this.#pipeline.currentAiJudgement(proposalId)
        : null;
    const codex = check ? codexView(check, codexJudgement) : null;
    if (!check || !codex) return { status: 'waiting', reason: 'codex_missing' };
    const claudeJudgement = this.currentSideJudgement(proposalId, 'claude');
    if (!claudeJudgement)
      return { status: 'waiting', reason: 'claude_missing' };
    const claude = sideView(claudeJudgement);
    // 版の繰り上げで片方だけ再判定された場合、古い版の判定とは照合しない。
    if (
      codex.stage === 'cx01' &&
      claude.stage === 'cx01' &&
      codex.promptVersion !== claude.promptVersion
    ) {
      return { status: 'waiting', reason: 'prompt_version_differs' };
    }
    const codexJudgementId = codex.stage === 'cx01' ? codexJudgement!.id : null;
    const existing = this.#dual.reconciliationFor(
      proposalId,
      check.id,
      codexJudgementId,
      claudeJudgement.id,
    );
    if (existing) return { status: 'reconciled', reconciliation: existing };
    const { outcome, differences } = compareViews(codex, claude);
    const autoConfirm = this.#autoConfirmEnabled();
    const reconciliation = this.#dual.insertReconciliation({
      proposalId,
      codexCheckId: check.id,
      codexJudgementId,
      claudeJudgementId: claudeJudgement.id,
      promptVersion:
        codex.stage === 'cx01' && claude.stage === 'cx01'
          ? codex.promptVersion
          : null,
      outcome,
      differences,
      autoConfirm,
      createdAt: this.#now(),
    });
    if (
      !autoConfirm ||
      (outcome !== 'match_approve' &&
        outcome !== 'match_reject' &&
        outcome !== 'match_card')
    ) {
      return { status: 'reconciled', reconciliation };
    }
    const applied = this.#apply(outcome, proposalId, check, codexJudgement);
    return {
      status: 'reconciled',
      reconciliation: this.#dual.markApplied(
        reconciliation.id,
        applied.status === 'confirmed'
          ? { judgementId: applied.judgement.id }
          : {
              error:
                'error' in applied
                  ? `${applied.status}:${applied.error}`
                  : applied.status,
            },
        this.#now(),
      ),
    };
  }

  /** 開発者の確定と同じ処理 (同じ状態・同じ通知) を、codex の記録を元に呼ぶ。 */
  #apply(
    outcome: 'match_approve' | 'match_reject' | 'match_card',
    proposalId: string,
    check: StoredProposalCheck,
    codexJudgement: StoredJudgement | null,
  ): PipelineMutationResult {
    if (check.finalVerdict !== 'pass') {
      return this.#judgements.confirmE6Rejection(proposalId, {
        checkId: check.id,
        actor: DUAL_JUDGEMENT_ACTOR,
      });
    }
    if (!codexJudgement) return { status: 'not_found' };
    if (outcome === 'match_approve') {
      if (!codexJudgement.spec || !codexJudgement.scaffoldMeta) {
        return { status: 'conflict', error: 'codex_spec_missing' };
      }
      return this.#judgements.approveSpec(proposalId, {
        judgementId: codexJudgement.id,
        actor: DUAL_JUDGEMENT_ACTOR,
        // approveSpec は SPEC を検証し直し、source を提案から付け直す。
        spec: codexJudgement.spec,
        scaffoldMeta: codexJudgement.scaffoldMeta,
      });
    }
    return this.#judgements.confirmCxRejection(proposalId, {
      judgementId: codexJudgement.id,
      actor: DUAL_JUDGEMENT_ACTOR,
    });
  }

  #resolution(
    reconciliation: StoredReconciliation,
  ): ReconciliationResolution | null {
    const row =
      reconciliation.codexJudgementId === null
        ? this.#pipeline.developerConfirmation(
            reconciliation.proposalId,
            null,
            reconciliation.codexCheckId,
          )
        : this.#pipeline.developerConfirmation(
            reconciliation.proposalId,
            reconciliation.codexJudgementId,
            null,
          );
    return row
      ? {
          judgementId: row.id,
          verdict: row.verdict,
          rejectCategory: row.rejectCategory,
          actor: row.actor,
          automatic: row.actor === DUAL_JUDGEMENT_ACTOR,
          createdAt: row.createdAt,
        }
      : null;
  }

  #detail(reconciliation: StoredReconciliation): ReconciliationDetail {
    const proposal = this.#proposals.findById(reconciliation.proposalId);
    const check = this.#injection.checkForProposal(reconciliation.proposalId);
    const codexJudgement =
      reconciliation.codexJudgementId === null
        ? null
        : this.#pipeline.judgement(reconciliation.codexJudgementId);
    const claudeJudgement = this.#dual.sideJudgement(
      reconciliation.claudeJudgementId,
    );
    return {
      reconciliation,
      proposal: proposal
        ? {
            id: proposal.id,
            name: proposal.name,
            body: proposal.body,
            status: proposal.status,
          }
        : null,
      codex: {
        check,
        judgement: codexJudgement,
        view: check ? codexView(check, codexJudgement) : null,
      },
      claude: {
        judgement: claudeJudgement,
        view: claudeJudgement ? sideView(claudeJudgement) : null,
      },
      resolution: this.#resolution(reconciliation),
    };
  }

  /** 照合の一覧 (新しい順)。outcome を指定すると、その結果だけ。 */
  list(outcome: unknown, limit = 50): ReconciliationDetail[] | null {
    if (
      outcome !== undefined &&
      outcome !== null &&
      !RECONCILIATION_OUTCOMES.includes(outcome as never)
    ) {
      return null;
    }
    return this.#dual
      .reconciliations(
        (outcome as ReconciliationOutcome | undefined) ?? null,
        Math.min(Math.max(1, Math.trunc(limit)), 500),
      )
      .map((reconciliation) => this.#detail(reconciliation));
  }

  /** 影運転の評価用: 結果ごとの件数と、開発者 (または自動) がどう確定したか。 */
  stats(): ReconciliationStats {
    const byOutcome = Object.fromEntries(
      RECONCILIATION_OUTCOMES.map((outcome) => [
        outcome,
        {
          total: 0,
          autoConfirmed: 0,
          resolvedApprove: 0,
          resolvedReject: 0,
          unresolved: 0,
        },
      ]),
    ) as ReconciliationStats['byOutcome'];
    const latest = this.#dual.latestReconciliationPerProposal();
    for (const reconciliation of latest) {
      const bucket = byOutcome[reconciliation.outcome];
      bucket.total += 1;
      const resolution = this.#resolution(reconciliation);
      if (!resolution) bucket.unresolved += 1;
      else if (resolution.verdict === 'approve') bucket.resolvedApprove += 1;
      else bucket.resolvedReject += 1;
      if (resolution?.automatic) bucket.autoConfirmed += 1;
    }
    return {
      proposals: latest.length,
      byOutcome,
      mismatchRate:
        latest.length === 0 ? null : byOutcome.mismatch.total / latest.length,
    };
  }

  /**
   * 確定した CX-01 の却下を審査待ちに戻す。利用者への通知は出さない。
   * 戻した時点より前の判定は「過去のもの」として扱い、両側の再判定を待つ。
   * E6 (注入検査) の却下は、検査の行が提案 1 件に 1 行でカードも確定済みのため
   * 戻せない。
   */
  reopen(proposalId: string, input: unknown): ReopenResult {
    const value = object(input);
    const actor = nonempty(value?.actor, 200);
    const reason = nonempty(value?.reason, 1_000);
    if (!actor || !reason) {
      return { status: 'invalid', error: 'invalid_reopen' };
    }
    return this.#pipeline.transaction((): ReopenResult => {
      const proposal = this.#proposals.findById(proposalId);
      if (!proposal) return { status: 'not_found' };
      if (proposal.status !== 'rejected') {
        return { status: 'conflict', error: 'not_rejected' };
      }
      const latest = this.#pipeline.latestJudgement(proposalId);
      if (
        !latest ||
        latest.decidedBy !== 'developer' ||
        latest.verdict !== 'reject'
      ) {
        return { status: 'conflict', error: 'no_confirmed_rejection' };
      }
      if (latest.sourceJudgementId === null) {
        return { status: 'conflict', error: 'e6_rejection_not_reopenable' };
      }
      const transitioned = this.#proposals.reopenRejected(
        proposalId,
        this.#now(),
      );
      if (transitioned !== 'reopened') {
        return { status: 'conflict', error: transitioned };
      }
      const reopening = this.#pipeline.insertReopening({
        proposalId,
        sideJudgementWatermark: this.#dual.maxSideJudgementId(proposalId),
        priorReasonCode: proposal.reasonCode ?? null,
        priorReasonText: proposal.reasonText ?? null,
        reason,
        actor,
        createdAt: this.#now(),
      });
      return { status: 'reopened', reopening };
    });
  }
}
