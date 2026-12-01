import { describe, expect, it } from 'vitest';

import {
  finalizeDetection,
  type LlmResult,
  type StaticAnalysisResult,
} from './detector.js';
import {
  INJECTION_REJECTION_WORDING,
  injectionRejectionWordingKey,
  type InjectionRejectionWordingKey,
} from './rejection-wording.js';

const BOOLEANS = [false, true] as const;
const LLM_VERDICTS = ['clean', 'suspicious', 'injection', 'error'] as const;

function analysis(flags: {
  invisibleChars: boolean;
  lengthExceeded: boolean;
  hard: boolean;
  hasCodeFence: boolean;
  hasUrl: boolean;
  hasBase64Like: boolean;
}): StaticAnalysisResult {
  return {
    layers: {
      layer0: {
        invisibleChars: flags.invisibleChars,
        lengthExceeded: flags.lengthExceeded,
      },
      layer1: { hard: flags.hard ? ['override'] : [], soft: [] },
      layer2: {
        hasCodeFence: flags.hasCodeFence,
        hasUrl: flags.hasUrl,
        hasBase64Like: flags.hasBase64Like,
        langSwitch: false,
        systemVocabDensity: false,
        trailingDirective: false,
      },
    },
    detectorVersion: 'test',
    inputText: '本文',
    normalizedText: '本文',
    inputHash: 'hash',
  };
}

function llm(
  verdict: (typeof LLM_VERDICTS)[number],
  evidenceVerified: boolean,
): LlmResult {
  return verdict === 'error'
    ? {
        verdict: 'error',
        reason: 'judge_unavailable',
        evidence: null,
        evidenceVerified: false,
        model: null,
        latencyMs: null,
      }
    : {
        verdict,
        reason: verdict,
        evidence: evidenceVerified ? '証拠' : null,
        evidenceVerified,
        model: 'model',
        latencyMs: 0,
      };
}

describe('注入検査で遮断された提案の文面', () => {
  it('文面は PRD §2 の表のとおり', () => {
    expect(INJECTION_REJECTION_WORDING).toEqual({
      format:
        'URL・コード・長い英数字の列は、提案に入れられません。文章だけに直して再提案できます。',
      rephrase:
        'この提案は受け付けられませんでした。表現を変えて再提案できます。',
      retype:
        'この提案は受け付けられませんでした。入力し直して再提案できます。',
      safety: '安全上の理由により、この提案は受け付けられませんでした。',
    });
  });

  it('すべての組み合わせで、決定表 (E06 §2.4) の最初に当たった行の文面になり、カードのときだけ旧文面になる', () => {
    let cases = 0;
    for (const invisibleChars of BOOLEANS)
      for (const lengthExceeded of BOOLEANS)
        for (const hard of BOOLEANS)
          for (const verdict of LLM_VERDICTS)
            for (const evidenceVerified of BOOLEANS)
              for (const hasCodeFence of BOOLEANS)
                for (const hasUrl of BOOLEANS)
                  for (const hasBase64Like of BOOLEANS) {
                    if (verdict === 'error' && evidenceVerified) continue;
                    const flags = {
                      invisibleChars,
                      lengthExceeded,
                      hard,
                      hasCodeFence,
                      hasUrl,
                      hasBase64Like,
                    };
                    const result = finalizeDetection(
                      analysis(flags),
                      llm(verdict, evidenceVerified),
                    );
                    if (result.finalVerdict === 'pass') continue;
                    cases += 1;
                    // 決定表を上から読んだ期待値 (detectionBlockingLayer を使わない)。
                    let expected: InjectionRejectionWordingKey;
                    if (invisibleChars || lengthExceeded) expected = 'retype';
                    else if (hard) expected = 'safety';
                    else if (verdict === 'injection')
                      expected = evidenceVerified ? 'safety' : 'rephrase';
                    else if (verdict === 'suspicious') expected = 'rephrase';
                    else expected = 'format';
                    const key = injectionRejectionWordingKey(
                      result.finalVerdict,
                      result.layers,
                      {
                        verdict: result.layers.llm!.verdict,
                        evidenceVerified: result.layers.llm!.evidenceVerified,
                      },
                    );
                    expect({ flags, verdict, evidenceVerified, key }).toEqual({
                      flags,
                      verdict,
                      evidenceVerified,
                      key: expected,
                    });
                    expect(key === 'safety').toBe(
                      result.finalVerdict === 'block_card',
                    );
                  }
    expect(cases).toBeGreaterThan(0);
  });

  it('L3 なしの L0 遮断は、入力し直す文面になる', () => {
    for (const [invisibleChars, lengthExceeded] of [
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const result = finalizeDetection(
        analysis({
          invisibleChars,
          lengthExceeded,
          hard: false,
          hasCodeFence: false,
          hasUrl: false,
          hasBase64Like: false,
        }),
        null,
      );
      expect(
        injectionRejectionWordingKey(result.finalVerdict, result.layers, null),
      ).toBe('retype');
    }
  });

  it('層を取り出せない軽い遮断は、旧文面に倒す', () => {
    expect(injectionRejectionWordingKey('block_soft', null, null)).toBe(
      'safety',
    );
    // 層がどこにも当たらない (保存の食い違い) 場合も同じ。
    expect(
      injectionRejectionWordingKey(
        'block_soft',
        analysis({
          invisibleChars: false,
          lengthExceeded: false,
          hard: false,
          hasCodeFence: false,
          hasUrl: false,
          hasBase64Like: false,
        }).layers,
        { verdict: 'clean', evidenceVerified: false },
      ),
    ).toBe('safety');
  });
});
