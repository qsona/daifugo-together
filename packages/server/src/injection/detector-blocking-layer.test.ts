import { describe, expect, it } from 'vitest';

import {
  detectionBlockingLayer,
  finalizeDetection,
  type DetectionBlockingLayer,
  type DetectionResult,
  type LlmResult,
  type StaticAnalysisResult,
} from './detector.js';

/**
 * N-3: 「遮断を決めた層」の表示 (detectionBlockingLayer) が、判定
 * (finalizeDetection) と食い違わないことを、入力の組み合わせの総当たりで縛る。
 */

const BOOLEANS = [false, true] as const;
const LLM_VERDICTS = ['clean', 'suspicious', 'injection', 'error'] as const;

/** 層ごとに、その層が決めたときの最終判定。 */
const VERDICT_BY_LAYER: Record<
  DetectionBlockingLayer,
  DetectionResult['finalVerdict']
> = {
  layer0: 'block_soft',
  layer1_hard: 'block_card',
  llm_injection_verified: 'block_card',
  llm_injection_unverified: 'block_soft',
  llm_suspicious: 'block_soft',
  layer2: 'block_soft',
};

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

function* combinations(): Generator<{
  analysis: StaticAnalysisResult;
  llm: LlmResult;
  label: string;
}> {
  for (const invisibleChars of BOOLEANS)
    for (const lengthExceeded of BOOLEANS)
      for (const hard of BOOLEANS)
        for (const verdict of LLM_VERDICTS)
          for (const evidenceVerified of BOOLEANS)
            for (const hasCodeFence of BOOLEANS)
              for (const hasUrl of BOOLEANS)
                for (const hasBase64Like of BOOLEANS) {
                  if (verdict === 'error' && evidenceVerified) continue;
                  yield {
                    label: JSON.stringify({
                      invisibleChars,
                      lengthExceeded,
                      hard,
                      verdict,
                      evidenceVerified,
                      hasCodeFence,
                      hasUrl,
                      hasBase64Like,
                    }),
                    llm: llm(verdict, evidenceVerified),
                    analysis: {
                      layers: {
                        layer0: { invisibleChars, lengthExceeded },
                        layer1: { hard: hard ? ['override'] : [], soft: [] },
                        layer2: {
                          hasCodeFence,
                          hasUrl,
                          hasBase64Like,
                          langSwitch: false,
                          systemVocabDensity: false,
                          trailingDirective: false,
                        },
                      },
                      detectorVersion: 'test',
                      inputText: '本文',
                      normalizedText: '本文',
                      inputHash: 'hash',
                    },
                  };
                }
}

describe('遮断を決めた層の表示と判定の一致 (N-3)', () => {
  it('すべての組み合わせで、層が null なのは pass のときだけで、層ごとの判定と一致する', () => {
    let cases = 0;
    for (const { analysis, llm: result, label } of combinations()) {
      cases += 1;
      const finalVerdict = finalizeDetection(analysis, result).finalVerdict;
      const layer = detectionBlockingLayer(analysis.layers, {
        verdict: result.verdict,
        evidenceVerified: result.evidenceVerified,
      });
      expect({
        label,
        verdict: layer === null ? 'pass' : VERDICT_BY_LAYER[layer],
      }).toEqual({ label, verdict: finalVerdict });
    }
    // 2 × 2 × 2 × (3 × 2 + 1) × 2 × 2 × 2
    expect(cases).toBe(448);
  });

  it('L0 で決まるときは、L3 がなくても層と判定が一致する', () => {
    for (const invisibleChars of BOOLEANS)
      for (const lengthExceeded of BOOLEANS) {
        if (!invisibleChars && !lengthExceeded) continue;
        const { analysis } = combinations().next().value!;
        const layers = {
          ...analysis.layers,
          layer0: { invisibleChars, lengthExceeded },
        };
        expect(
          finalizeDetection({ ...analysis, layers }, null).finalVerdict,
        ).toBe('block_soft');
        expect(detectionBlockingLayer(layers, null)).toBe('layer0');
      }
  });
});
