import type {
  ReconciliationDetail,
  ReconciliationStats,
  SideView,
} from '@daifugo/server';

const OUTCOME_LABELS: Record<string, string> = {
  match_approve: '一致: 通す',
  match_reject: '一致: 却下',
  match_card: '一致: 遮断 + カード',
  match_extension: '一致: エンジン拡張が要る',
  mismatch: 'ずれ',
};

const DIFFERENCE_LABELS: Record<string, string> = {
  verdict: '通すか却下か',
  reject_category: '却下の区分',
  card: 'カードの有無',
  extension: 'エンジン拡張が要るか',
  needs_review: '要確認がある',
  e6: '注入検査の判定',
};

function viewLabel(view: SideView | null): string {
  if (!view) return '判定なし';
  const stage = view.stage === 'e6' ? 'E6' : 'CX-01';
  switch (view.decision) {
    case 'approve':
      return `${stage} 通す`;
    case 'extension':
      return `${stage} エンジン拡張が要る`;
    case 'needs_review':
      return `${stage} 要確認`;
    case 'reject':
      return `${stage} 却下(${view.rejectCategory ?? '区分なし'})${
        view.card ? ' + カード' : ''
      }`;
  }
}

function indent(value: string, prefix = '    '): string {
  return value
    .split(/\r?\n/u)
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

function percentage(value: number | null): string {
  return value === null ? '不明' : `${String(Math.round(value * 100))}%`;
}

/** ずれた提案を、2 つの判定と理由を並べて読める形にする。 */
export function formatReconciliation(detail: ReconciliationDetail): string {
  const { reconciliation, proposal, codex, claude, resolution } = detail;
  const codexJudgement = codex.judgement;
  const claudeJudgement = claude.judgement;
  const lines = [
    `#${String(reconciliation.id)} ${
      OUTCOME_LABELS[reconciliation.outcome] ?? reconciliation.outcome
    }${
      reconciliation.differences.length === 0
        ? ''
        : `(違い: ${reconciliation.differences
            .map((difference) => DIFFERENCE_LABELS[difference] ?? difference)
            .join('、')})`
    }`,
    `  提案: ${proposal?.id ?? reconciliation.proposalId} ${
      proposal ? `「${proposal.name}」(${proposal.status})` : ''
    }`.trimEnd(),
    ...(proposal ? [indent(proposal.body)] : []),
    `  版: ${reconciliation.promptVersion ?? '(E6 で遮断した側あり)'} / 自動確定: ${
      reconciliation.autoConfirm ? '入' : '切'
    }`,
    '  Codex:',
    `    判定: ${viewLabel(codex.view)}${
      codexJudgement ? ` / 確信度 ${percentage(codexJudgement.confidence)}` : ''
    }`,
    ...(codex.check
      ? [`    E6: ${codex.check.finalVerdict}(L3 ${codex.check.llmVerdict})`]
      : []),
    ...(codexJudgement?.reasonForUser
      ? [`    利用者向け理由: ${codexJudgement.reasonForUser}`]
      : []),
    ...(codexJudgement
      ? [`    内部理由:\n${indent(codexJudgement.reasonInternal, '      ')}`]
      : []),
    ...(codexJudgement?.spec ? [`    SPEC: ${codexJudgement.spec.name}`] : []),
    '  Claude:',
    `    判定: ${viewLabel(claude.view)}${
      claudeJudgement?.cx01
        ? ` / 確信度 ${percentage(claudeJudgement.cx01.confidence)}`
        : ''
    }${claudeJudgement ? ` / ${claudeJudgement.model}` : ''}`,
    ...(claudeJudgement
      ? [
          `    E6: ${claudeJudgement.e6.finalVerdict}(L3 ${claudeJudgement.e6.llmVerdict}: ${claudeJudgement.e6.reason})`,
        ]
      : []),
    ...(claudeJudgement?.cx01?.reasonForUser
      ? [`    利用者向け理由: ${claudeJudgement.cx01.reasonForUser}`]
      : []),
    ...(claudeJudgement?.cx01
      ? [
          `    内部理由:\n${indent(claudeJudgement.cx01.reasonInternal, '      ')}`,
        ]
      : []),
    ...(claudeJudgement?.cx01?.spec
      ? [`    SPEC: ${claudeJudgement.cx01.spec.name}`]
      : []),
    `  確定: ${
      resolution
        ? `${resolution.verdict}${
            resolution.rejectCategory ? `(${resolution.rejectCategory})` : ''
          } by ${resolution.automatic ? '自動' : (resolution.actor ?? '不明')}`
        : reconciliation.applyError
          ? `未確定(自動確定に失敗: ${reconciliation.applyError})`
          : '未確定(開発者が confirm / review で確定する)'
    }`,
  ];
  return lines.join('\n');
}

export function formatStats(stats: ReconciliationStats): string {
  const lines = [
    `照合した提案: ${String(stats.proposals)} 件 / ずれた割合: ${percentage(
      stats.mismatchRate,
    )}`,
  ];
  for (const [outcome, bucket] of Object.entries(stats.byOutcome)) {
    lines.push(
      `  ${OUTCOME_LABELS[outcome] ?? outcome}: ${String(bucket.total)} 件(自動確定 ${String(
        bucket.autoConfirmed,
      )} / 確定で通す ${String(bucket.resolvedApprove)} / 確定で却下 ${String(
        bucket.resolvedReject,
      )} / 未確定 ${String(bucket.unresolved)})`,
    );
  }
  return lines.join('\n');
}
