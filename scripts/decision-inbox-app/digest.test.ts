// 依頼を書く側(packages/pipeline)の本物の出力を、アプリが読み取れることを確かめる。
// 見出しや行の形が変わると、ここが落ちる。

import { describe, expect, it } from 'vitest';

import {
  renderRulePrPacket,
  type PacketInput,
} from '../../packages/pipeline/src/factory-packet.js';
import {
  planJudgementRequest,
  planSingleJudgementRequest,
  renderJudgementRequest,
  renderSingleJudgementRequest,
} from '../../packages/pipeline/src/factory-request.js';
import {
  MARK,
  confirmationItem,
  reconciliationDetail,
  storedJudgement,
} from '../../packages/pipeline/src/factory-test-helpers.test-support.js';
import { digestOf, duplicatedRules, parseRequest } from './model.js';

const P1 = '01M8RNMWMYHSGW1YRQWAD82GG3';

const digest = (kind: string, body: string) => {
  const request = parseRequest(
    `---\nid: R-1\nkind: ${kind}\nstatus: presented\n---\n\n${body}`,
  );
  return digestOf(request) as never as {
    type: string;
    judges: Array<{
      name: string;
      verdict: string | null;
      rejects?: boolean;
      duplicate?: boolean;
      reasons: Array<{ label: string; text: string }>;
    }>;
    checks: { names: string[]; bad: Array<Record<string, string>> } | null;
    review: {
      note?: string;
      high: number;
      medium: number;
      low: number;
      findings: Array<{ aspect: string; text: string }>;
    } | null;
  } | null;
};

describe('却下の確認: AI の判定と理由', () => {
  const dual = (overrides: Parameters<typeof reconciliationDetail>[2]) => {
    const detail = reconciliationDetail(3, P1, overrides);
    const plan = planJudgementRequest(detail);
    return digest(plan.kind, renderJudgementRequest(detail, plan));
  };
  const single = (item: unknown) => {
    const plan = planSingleJudgementRequest(item as never);
    return digest(plan.kind, renderSingleJudgementRequest(item as never, plan));
  };

  it('2 つの AI の審査では、それぞれの判定と、2 種類の理由を読み取る', () => {
    const result = dual({ outcome: 'match_reject', codexVerdict: 'reject' })!;
    expect(result.type).toBe('rejection');
    expect(result.judges.map((judge) => judge.name)).toEqual([
      'Codex',
      'Claude',
    ]);
    expect(result.judges[0]).toMatchObject({
      verdict: '却下(既存のルールと重複)、確信度 80%',
      duplicate: true,
      reasons: [
        { label: 'くわしい理由', text: `${MARK.reasonCodex} 内部` },
        { label: '提案者向けの理由', text: `${MARK.reasonCodex} 利用者向け` },
      ],
    });
    expect(result.judges[1]!.verdict).toContain('ゲームが成り立たなくなる');
    expect(result.judges[1]!.duplicate).toBe(false);
  });

  it('1 つの AI の審査も読み取る', () => {
    const result = single(
      confirmationItem(P1, {
        judgement: {
          ...storedJudgement(105, P1, { verdict: 'reject' }),
          model: 'claude-opus-5-5',
        },
      }),
    )!;
    expect(result.judges).toHaveLength(1);
    expect(result.judges[0]).toMatchObject({ name: 'Claude', rejects: true });
    expect(result.judges[0]!.reasons.length).toBeGreaterThan(0);
  });

  it('注入検査で止めたときは、その理由と、根拠にした提案の文を出す', () => {
    const result = dual({ codexVerdict: 'reject', codexE6: 'block_card' })!;
    expect(result.judges[0]).toMatchObject({
      verdict: '却下(AI への不正な指示の疑い)',
      reasons: [
        { label: '理由', text: `${MARK.reasonCodex} E6` },
        { label: '根拠にした提案の文', text: MARK.body },
      ],
    });
  });

  it('理由が依頼に載っていなければ、理由なしで返す(画面は読み取れなかったと書く)', () => {
    const result = single(
      confirmationItem(P1, { checkId: 44, finalVerdict: 'block_card' }),
    )!;
    expect(result.judges[0]).toMatchObject({ rejects: true, reasons: [] });
  });

  it('却下のない確認と、エンジンの拡張の確認には出さない', () => {
    expect(
      single(
        confirmationItem(P1, {
          judgement: storedJudgement(105, P1, { verdict: 'approve' }),
        }),
      ),
    ).toBeNull();
    expect(
      dual({
        outcome: 'match_extension',
        codexVerdict: 'needs_review',
        extension: true,
      }),
    ).toBeNull();
  });

  it('題名が却下なのに判定を読み取れなければ、空で返す(null にしない)', () => {
    expect(
      digest('judgement-confirm', '# 審査の確認: 照合 #1(一致: 却下)\n\n本文'),
    ).toEqual({ type: 'rejection', judges: [] });
  });
});

describe('重複とされたルール', () => {
  const judges = (text: string, duplicate = true) => [
    { duplicate, reasons: [{ label: 'くわしい理由', text }] },
  ];
  const known = {
    rules: [{ name: '8切り', description: '8を出すと場が流れる' }],
    rows: [
      { proposalId: 'own', name: '救急車（99車）', body: '自分' },
      { proposalId: 'other', name: '救急車', body: '9を2枚' },
    ],
    own: 'own',
  };

  it('理由の中のかぎかっこの名前と、完全に同じルールだけを出す', () => {
    expect(
      duplicatedRules(
        judges('「8を出すと流れる」は、既存ルール『8切り』と同じ'),
        known,
      ),
    ).toEqual([{ name: '8切り', text: '8を出すと場が流れる', released: true }]);
    expect(
      duplicatedRules(judges('「救急車（99車）」は「救急車」と同じ'), known),
    ).toEqual([{ name: '救急車', text: '9を2枚', released: false }]);
  });

  it('名前がない、または重複が理由でなければ、出さない', () => {
    expect(duplicatedRules(judges('8切りと同じ'), known)).toEqual([]);
    expect(duplicatedRules(judges('「8切り」', false), known)).toEqual([]);
    expect(duplicatedRules(judges('「8切り」'), { own: null })).toEqual([]);
  });
});

describe('PR の公開: 検査と重い指摘', () => {
  const finding = (severity: string, message: string) => ({
    severity,
    aspect: 'wording',
    location: 'rule.ts',
    message,
  });
  const packet = (
    review: unknown,
    required: Record<string, string> = {},
    others = { passed: 1, failed: 0, pending: 0 },
  ) => {
    const states = {
      'diff-guard': 'pass',
      quality: 'pass',
      'rule-tests': 'pass',
      simulation: 'pass',
      ...required,
    };
    const failed =
      Object.values(states).some((state) => state !== 'pass') ||
      others.failed > 0;
    const spec = {
      name: '名前',
      summary: '説明',
      hooks: [],
      effects: [],
      engineFeatures: [],
      testPoints: ['a'],
      notes: '',
    };
    return digest(
      'rule-pr',
      renderRulePrPacket({
        item: {
          job: { id: 7, implementationAttempt: 1, ruleId: 'r0042-x' },
          proposal: { id: P1, name: '名前', body: '本文' },
          spec,
          scaffoldMeta: { slug: 'x', messages: {} },
        },
        pr: {
          number: 12,
          headRefOid: 'a'.repeat(40),
          additions: 1,
          deletions: 0,
          changedFiles: 1,
        },
        checks: {
          status: failed ? 'failed' : 'passed',
          required: states,
          others,
        },
        repositoryUrl: 'https://github.com/qsona/daifugo-together',
        reconciliation: null,
        classification: { status: 'skipped', reason: 'checks-not-passed' },
        review,
        shipping: null,
        createdAt: 1,
      } as unknown as PacketInput),
    )!;
  };
  const reviewed = (findings: unknown[]) => ({
    status: 'reviewed',
    model: 'claude-opus-5-5',
    findings,
  });

  it('重い指摘だけを、改行も含めてそのまま出し、ほかは件数にする', () => {
    const result = packet(
      reviewed([
        finding('low', '軽い'),
        finding('high', '重い 1\n\n続き'),
        finding('medium', '中くらい'),
        finding('high', '重い 2'),
      ]),
    );
    expect(result.checks!.bad).toEqual([]);
    expect(result.checks!.names).toHaveLength(5);
    expect(result.review).toEqual({
      high: 2,
      medium: 1,
      low: 1,
      findings: [
        {
          aspect: '文言の誤解されやすさ',
          text: '場所: rule.ts\n重い 1\n\n続き',
        },
        { aspect: '文言の誤解されやすさ', text: '場所: rule.ts\n重い 2' },
      ],
    });
  });

  it('上限で切られても、重い指摘の件数は減らない', () => {
    const { review } = packet(
      reviewed(
        Array.from({ length: 25 }, (_, i) => finding('high', `指摘 ${i}`)),
      ),
    );
    expect(review!.high).toBe(25);
    expect(review!.findings.length).toBeLessThan(25);
  });

  it('失敗、実行中、結果のない検査を、成功と区別する', () => {
    const result = packet(
      reviewed([]),
      { quality: 'fail', simulation: 'missing' },
      { passed: 0, failed: 1, pending: 0 },
    );
    expect(result.checks!.bad.map((check) => check.name)).toEqual([
      '品質',
      'シミュレーション',
      'ほかの検査',
    ]);
    expect(result.checks!.bad[0]!.state).toBe('失敗');
  });

  it.each([
    [{ status: 'skipped' }, '実行していない'],
    [{ status: 'omitted' }, '載せられなかった'],
    [{ status: 'failed', kind: 'timeout' }, '実行できなかった'],
    [{ status: 'reviewed', model: 'm', findings: [] }, '指摘を返さなかった'],
  ])('指摘がない事情を、依頼のとおりに書く: %j', (review, words) => {
    expect(packet(review).review!.note).toContain(words);
  });

  it('形が崩れた依頼は、読み取れなかった(null)とする', () => {
    expect(digest('rule-pr', '# PR\n\n## PR の検査\n\n')).toEqual({
      type: 'pr',
      checks: null,
      review: null,
    });
  });
});
