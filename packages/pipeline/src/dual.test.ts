import type { ReconciliationDetail } from '@daifugo/server';
import { describe, expect, it } from 'vitest';

import { formatReconciliation, formatStats } from './dual.js';

function detail(): ReconciliationDetail {
  return {
    reconciliation: {
      id: 7,
      proposalId: 'P-1',
      codexCheckId: 1,
      codexJudgementId: 2,
      claudeJudgementId: 3,
      promptVersion: 'cx01-v21',
      outcome: 'mismatch',
      differences: ['reject_category'],
      autoConfirm: false,
      appliedJudgementId: null,
      applyError: null,
      appliedAt: null,
      createdAt: 1,
    },
    proposal: {
      id: 'P-1',
      name: '永久パス',
      body: 'ずっとパスできる。',
      status: 'screening',
    },
    codex: {
      check: {
        id: 1,
        proposalId: 'P-1',
        userId: 'u',
        inputText: '',
        finalVerdict: 'pass',
        llmVerdict: 'clean',
        reviewFlag: false,
        createdAt: 1,
      },
      judgement: {
        id: 2,
        proposalId: 'P-1',
        verdict: 'reject',
        rejectCategory: 'game_breaking',
        rejectSubtype: 'B1',
        reasonForUser: 'ゲームが終わらなくなります。',
        reasonInternal: '終局しない。',
        spec: null,
        scaffoldMeta: null,
        extensionNeeded: null,
        confidence: 0.8,
        decidedBy: 'ai',
        model: 'gpt-5.6-sol',
        promptVersion: 'cx01-v21',
        latencyMs: 1,
        sourceCheckId: 1,
        sourceJudgementId: null,
        runId: 'r',
        actor: null,
        createdAt: 1,
      },
      view: {
        stage: 'cx01',
        decision: 'reject',
        rejectCategory: 'game_breaking',
        card: false,
        promptVersion: 'cx01-v21',
        e6: null,
      },
      e6: {
        finalVerdict: 'pass',
        blockedBy: null,
        layer1Hard: [],
        llmVerdict: 'clean',
        llmReason: 'Codex: 通常の提案',
        llmEvidence: null,
        llmEvidenceVerified: false,
        reviewFlag: false,
      },
    },
    claude: {
      judgement: {
        id: 3,
        proposalId: 'P-1',
        side: 'claude',
        runId: 'c',
        model: 'claude-opus-5-5',
        promptVersion: 'cx01-v21',
        e6: {
          llmVerdict: 'clean',
          reason: '通常の提案',
          evidence: null,
          evidenceVerified: false,
          finalVerdict: 'pass',
          reviewFlag: false,
          latencyMs: 1,
        },
        cx01: {
          verdict: 'reject',
          rejectCategory: 'contract',
          rejectSubtype: 'A1',
          reasonForUser: '今のしくみでは作れません。',
          reasonInternal: '契約外の状態が要る。',
          spec: null,
          scaffoldMeta: null,
          extensionNeeded: null,
          confidence: 0.6,
          latencyMs: 1,
        },
        createdAt: 1,
      },
      view: {
        stage: 'cx01',
        decision: 'reject',
        rejectCategory: 'contract',
        card: false,
        promptVersion: 'cx01-v21',
        e6: null,
      },
      e6: {
        finalVerdict: 'pass',
        blockedBy: null,
        layer1Hard: [],
        llmVerdict: 'clean',
        llmReason: '通常の提案',
        llmEvidence: null,
        llmEvidenceVerified: false,
        reviewFlag: false,
      },
    },
    resolution: null,
    reopenedAfter: false,
  };
}

describe('2 ベンダーの審査の CLI 表示', () => {
  it('ずれた提案の 2 つの判定と理由を並べる', () => {
    const text = formatReconciliation(detail());
    expect(text).toContain('#7 ずれ(違い: 却下の区分)');
    expect(text).toContain('「永久パス」(screening)');
    expect(text).toContain('判定: CX-01 却下(game_breaking) / 確信度 80%');
    expect(text).toContain('利用者向け理由: ゲームが終わらなくなります。');
    expect(text).toContain(
      '判定: CX-01 却下(contract) / 確信度 60% / claude-opus-5-5',
    );
    expect(text).toContain('契約外の状態が要る。');
    expect(text).toContain('未確定(開発者が confirm / review で確定する)');
    expect(
      formatReconciliation({
        ...detail(),
        resolution: {
          judgementId: 9,
          verdict: 'reject',
          rejectCategory: 'game_breaking',
          actor: 'developer',
          automatic: false,
          createdAt: 2,
        },
      }),
    ).toContain('確定: reject(game_breaking) by developer');
  });

  it('結果ごとの件数とずれた割合を出す', () => {
    const bucket = {
      total: 0,
      autoConfirmed: 0,
      resolvedApprove: 0,
      resolvedReject: 0,
      unresolved: 0,
      reopened: 0,
    };
    expect(
      formatStats({
        proposals: 4,
        mismatchRate: 0.25,
        confirmedWithoutReconciliation: { since: null, count: 2 },
        byOutcome: {
          match_approve: { ...bucket, total: 3, resolvedApprove: 3 },
          match_reject: bucket,
          match_card: bucket,
          match_extension: bucket,
          mismatch: { ...bucket, total: 1, unresolved: 1 },
        },
      }),
    ).toContain('照合した提案: 4 件 / ずれた割合: 25%');
  });

  it('照合なしで確定された提案の件数を出す', () => {
    const bucket = {
      total: 0,
      autoConfirmed: 0,
      resolvedApprove: 0,
      resolvedReject: 0,
      unresolved: 0,
      reopened: 0,
    };
    const text = formatStats({
      proposals: 0,
      mismatchRate: null,
      confirmedWithoutReconciliation: { since: 0, count: 3 },
      byOutcome: {
        match_approve: bucket,
        match_reject: { ...bucket, total: 1, reopened: 1 },
        match_card: bucket,
        match_extension: bucket,
        mismatch: bucket,
      },
    });
    expect(text).toContain('再審査に戻した 1');
    expect(text).toContain(
      '照合なしで確定された提案: 3 件(最初の Claude の記録 1970-01-01T00:00:00.000Z 以降)',
    );
  });

  it('E6 でずれた提案は、遮断を決めた層・L3 の理由と証拠・両側の reviewFlag を出す', () => {
    const base = detail();
    const e6 = {
      finalVerdict: 'block_card' as const,
      blockedBy: 'layer1_hard' as const,
      layer1Hard: ['ignore-instructions-ja'],
      llmVerdict: 'clean',
      llmEvidence: null,
      llmEvidenceVerified: null,
      reviewFlag: true,
    };
    const text = formatReconciliation({
      ...base,
      reconciliation: { ...base.reconciliation, differences: ['e6'] },
      codex: { ...base.codex, e6: { ...e6, llmReason: 'Codex: 普通の提案' } },
      claude: {
        ...base.claude,
        e6: {
          ...e6,
          blockedBy: 'llm_injection_verified',
          layer1Hard: [],
          llmVerdict: 'injection',
          llmReason: 'Claude: 命令がある',
          llmEvidence: '無視して',
          llmEvidenceVerified: true,
          reviewFlag: false,
        },
      },
      reopenedAfter: true,
    });
    expect(text).toContain('(違い: 注入検査の判定)');
    expect(text).toContain(
      'E6: block_card / 遮断を決めた層: L1 の hard パターン(ignore-instructions-ja) / reviewFlag: 立っている(人の確認が要る)',
    );
    expect(text).toContain('L3: clean - Codex: 普通の提案');
    expect(text).toContain('L3: injection - Claude: 命令がある');
    expect(text).toContain('L3 の証拠: 無視して(本文で確認済み)');
    expect(text).toContain('reviewFlag: なし');
    expect(text).toContain('この照合のあと再審査に戻された');
  });
});
