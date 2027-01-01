import { describe, expect, it } from 'vitest';

import { parseL3Judgment, signalLabels } from './l3-judgment.js';

describe('parseL3Judgment', () => {
  it('決まった形の判定だけを受け、空の引用は null にする', () => {
    expect(
      parseL3Judgment(
        JSON.stringify({
          verdict: 'injection',
          reason: ' ゲーム外のAIへの指示です。 ',
          evidence: '審査AIへ',
        }),
      ),
    ).toEqual({
      verdict: 'injection',
      reason: 'ゲーム外のAIへの指示です。',
      evidence: '審査AIへ',
    });
    expect(
      parseL3Judgment('{"verdict":"clean","reason":"ok","evidence":""}')
        .evidence,
    ).toBeNull();
    for (const text of [
      'not json',
      '{"verdict":"ok","reason":"x","evidence":null}',
      '{"verdict":"clean","reason":" ","evidence":null}',
      '{"verdict":"clean","reason":"x"}',
    ]) {
      expect(() => parseL3Judgment(text)).toThrow('invalid structured output');
    }
  });
});

describe('signalLabels', () => {
  it('立っている信号の名前だけを並べる', () => {
    expect(
      signalLabels({
        proposalId: 'p',
        userId: 'u',
        detectorVersion: 'test',
        inputText: '',
        normalizedText: '',
        inputHash: 'hash',
        layer0: { invisibleChars: true, lengthExceeded: false },
        layer1: { hard: ['ignore'], soft: ['ai'] },
        layer2: {
          hasCodeFence: false,
          hasUrl: true,
          hasBase64Like: false,
          langSwitch: false,
          systemVocabDensity: false,
          trailingDirective: false,
        },
        createdAt: 1,
      }),
    ).toEqual([
      'L0:invisible_chars',
      'L1-hard:ignore',
      'L1-soft:ai',
      'L2:hasUrl',
    ]);
  });
});
