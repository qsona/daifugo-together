import { describe, expect, it } from 'vitest';

import { parseCxJudgeOutput } from './cx-judge-output.js';
import { CX01_PROMPT_VERSION } from './judge-prompt.js';

function approveOutput(
  messages = [{ key: 'fired', value: '八切り！' }],
): Record<string, unknown> {
  return {
    verdict: 'approve',
    rejectCategory: null,
    rejectSubtype: null,
    reasonForUser: null,
    reasonInternal: '契約v1で実装できる。',
    spec: {
      specVersion: 1,
      name: '八切り',
      summary: '8を含むプレイで場を流す。',
      hooks: ['afterPlay'],
      effects: ['clearField'],
      engineFeatures: [],
      testPoints: ['8で発動する', '8以外では発動しない'],
      notes: '',
    },
    scaffoldMeta: { slug: 'yagiri', contractVersion: 1, messages },
    confidence: 0.95,
  };
}

const METADATA = { model: 'claude-opus-5-5', latencyMs: 20 };

function parse(output: unknown) {
  return parseCxJudgeOutput(JSON.stringify(output), METADATA);
}

describe('parseCxJudgeOutput', () => {
  it('CX-01 の判定と SPEC を構造化し、messages を key と value の対にする', () => {
    expect(parse(approveOutput())).toMatchObject({
      verdict: 'approve',
      model: 'claude-opus-5-5',
      promptVersion: CX01_PROMPT_VERSION,
      latencyMs: 20,
      spec: { hooks: ['afterPlay'] },
      scaffoldMeta: { slug: 'yagiri', messages: { fired: '八切り！' } },
    });
  });

  it('spec の engineFeatures の宣言を、そのまま通す', () => {
    const output = approveOutput();
    (output.spec as Record<string, unknown>).engineFeatures = [
      'sequence',
      'jokers',
    ];
    expect(parse(output).spec?.engineFeatures).toEqual(['sequence', 'jokers']);
  });

  it('needs_review の extensionNeeded を落とさない', () => {
    const extensionNeeded = {
      capabilities: ['minigame:ab_vote', 'state:points'],
      sketch: '二択投票のミニゲームと、ゲームをまたがない得点状態が要る。',
    };
    expect(
      parse({
        verdict: 'needs_review',
        rejectCategory: null,
        rejectSubtype: null,
        reasonForUser: null,
        reasonInternal: '現行語彙では表現できない。',
        spec: null,
        scaffoldMeta: null,
        extensionNeeded,
        confidence: 0.6,
      }).extensionNeeded,
    ).toEqual(extensionNeeded);
  });

  it('message の key の重複と、JSON でない出力を断る', () => {
    expect(() =>
      parse(
        approveOutput([
          { key: 'fired', value: '八切り！' },
          { key: 'fired', value: '重複' },
        ]),
      ),
    ).toThrow('invalid structured output');
    expect(() => parseCxJudgeOutput('not json', METADATA)).toThrow(
      'non-JSON output',
    );
  });
});
