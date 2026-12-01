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
    },
    resolution: null,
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
    };
    expect(
      formatStats({
        proposals: 4,
        mismatchRate: 0.25,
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
});
