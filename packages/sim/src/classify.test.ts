import type { RuleModule } from '@daifugo/core';
import { describe, expect, it } from 'vitest';

import {
  classifyRule,
  DEFAULT_THRESHOLDS,
  emptyVocabulary,
  mergeVocabulary,
  registeredVocabulary,
  sourceVocabulary,
  type ClassifyInput,
  type SimulationStats,
  type Vocabulary,
} from './classify.js';
import { classifyRules, summarizeAll } from './classify-cli.js';

function module(id: string, hooks: RuleModule['hooks'] = {}): RuleModule {
  return {
    meta: {
      ruleId: id,
      name: id,
      description: id,
      kind: 'original',
      proposalId: `proposal-${id}`,
      contractVersion: 2,
      messages: {},
    },
    hooks,
  };
}

function vocabulary(
  entries: Partial<Record<keyof Vocabulary, string[]>>,
): Vocabulary {
  const result = emptyVocabulary();
  for (const [dimension, values] of Object.entries(entries)) {
    for (const value of values) {
      result[dimension as keyof Vocabulary][value] = ['observed'];
    }
  }
  return result;
}

function stats(
  ruleIds: string[],
  overrides: Partial<SimulationStats> = {},
): SimulationStats {
  return {
    ruleIds,
    completedGames: 20,
    avgTurnsPerGame: 100,
    fireRates: Object.fromEntries(ruleIds.map((ruleId) => [ruleId, 0.5])),
    conflicts: {
      serverDefinition: 0,
      crossRule: 0,
      crossRuleResolutions: {},
      examples: [],
    },
    violations: [],
    disabledRuleIds: [],
    metrics: [],
    ...overrides,
  };
}

function input(overrides: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    ruleId: 'r0002-new',
    vocabulary: vocabulary({ hooks: ['afterPlay'], effects: ['clearField'] }),
    baselineVocabularies: {
      'r0001-old': vocabulary({
        hooks: ['afterPlay'],
        effects: ['clearField'],
      }),
    },
    single: stats(['r0002-new']),
    singles: { 'r0001-old': stats(['r0001-old']) },
    pairs: { 'r0001-old': stats(['r0001-old', 'r0002-new']) },
    thresholds: DEFAULT_THRESHOLDS,
    ...overrides,
  };
}

describe('ルールの語彙', () => {
  it('登録したフックとエンジン機能の宣言を拾う', () => {
    const rule = module('r0001-rule', {
      afterPlay: () => [],
      onGameEnd: () => [],
    });
    rule.meta = { ...rule.meta, engineFeatures: ['jokers'] };
    expect(registeredVocabulary(rule)).toEqual({
      hooks: { afterPlay: ['registered'], onGameEnd: ['registered'] },
      effects: {},
      inputKinds: {},
      miniGames: {},
      engineFeatures: { jokers: ['registered'] },
    });
  });

  it('コードの文字列から、効果・入力の種類・ミニゲームを拾い、語彙でないものは無視する', () => {
    const source = `
      if (card.kind === 'natural') return [{ type: 'clearField' }];
      if (input?.kind === 'integer') {}
      return [{ type: "requestChoice", kind: 'miniGame', miniGame: 'bomb_throw_15' },
        { type: 'notAnEffect' }, { from: { kind: 'hand' } }];
    `;
    const result = sourceVocabulary(source);
    expect(Object.keys(result.effects)).toEqual([
      'clearField',
      'requestChoice',
    ]);
    expect(Object.keys(result.inputKinds)).toEqual([
      'integer',
      'miniGameResult',
    ]);
    expect(Object.keys(result.miniGames)).toEqual(['bomb_throw_15']);
  });

  it('語彙の出どころをまとめて残す', () => {
    const merged = mergeVocabulary(
      vocabulary({ effects: ['clearField'] }),
      sourceVocabulary(`[{ type: 'clearField' }]`),
    );
    expect(merged.effects).toEqual({ clearField: ['observed', 'source'] });
  });
});

describe('区分の判定', () => {
  it('どれにも当たらなければ定型', () => {
    const result = classifyRule(input());
    expect(result.category).toBe('routine');
    expect(result.categoryLabel).toBe('定型');
    expect(result.conditions).toEqual([]);
    expect(result.existing).toBeNull();
  });

  it('main のどのルールも使っていない語彙は新しい語彙', () => {
    const result = classifyRule(
      input({
        vocabulary: vocabulary({
          hooks: ['afterPlay'],
          effects: ['clearField', 'skipTurns'],
          miniGames: ['bomb_throw_15'],
        }),
      }),
    );
    expect(result.category).toBe('new-vocabulary');
    expect(result.conditions.map((condition) => condition.detail)).toEqual([
      'effects: skipTurns (observed)',
      'miniGames: bomb_throw_15 (observed)',
    ]);
  });

  it('自分自身の語彙は、main の語彙として数えない', () => {
    const result = classifyRule(
      input({
        vocabulary: vocabulary({ effects: ['skipTurns'] }),
        baselineVocabularies: {
          'r0002-new': vocabulary({ effects: ['skipTurns'] }),
        },
        pairs: {},
      }),
    );
    expect(result.category).toBe('new-vocabulary');
  });

  it('2 本が関わる競合の解決が 1 件でもあれば競合。1 本の中の上書きは数えない', () => {
    const crossRule = classifyRule(
      input({
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            conflicts: {
              serverDefinition: 1,
              crossRule: 1,
              crossRuleResolutions: { adopted: 1, rejected: 1 },
              examples: [],
            },
          }),
        },
      }),
    );
    expect(crossRule.category).toBe('conflict');
    expect(crossRule.conditions[0]).toMatchObject({
      kind: 'conflict-resolution',
      withRuleId: 'r0001-old',
    });

    const withinRule = input({
      pairs: {
        'r0001-old': stats(['r0001-old', 'r0002-new'], {
          conflicts: {
            serverDefinition: 3,
            crossRule: 0,
            crossRuleResolutions: {},
            examples: [],
          },
        }),
      },
    });
    expect(classifyRule(withinRule).category).toBe('routine');
    expect(
      classifyRule({
        ...withinRule,
        thresholds: {
          ...DEFAULT_THRESHOLDS,
          conflictBasis: 'server-definition',
        },
      }).category,
    ).toBe('conflict');
  });

  it('発動の割合やゲームの長さが単独から大きく変わったら競合', () => {
    const fire = classifyRule(
      input({
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            fireRates: { 'r0001-old': 0.5, 'r0002-new': 0.95 },
          }),
        },
      }),
    );
    expect(fire.conditions.map((condition) => condition.kind)).toEqual([
      'fire-rate-shift',
    ]);

    const length = classifyRule(
      input({
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            avgTurnsPerGame: 160,
          }),
        },
      }),
    );
    expect(length.conditions.map((condition) => condition.kind)).toEqual([
      'game-length-shift',
    ]);

    const within = classifyRule(
      input({
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            avgTurnsPerGame: 105,
            fireRates: { 'r0001-old': 0.6, 'r0002-new': 0.4 },
          }),
        },
      }),
    );
    expect(within.category).toBe('routine');
  });

  it('不変条件の違反と時間切れは競合', () => {
    const result = classifyRule(
      input({
        singles: {
          'r0001-old': stats(['r0001-old']),
          'r0003-slow': stats(['r0003-slow']),
        },
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            violations: ['pair/seed-0: card-conservation: action=1'],
          }),
          'r0003-slow': null,
        },
      }),
    );
    expect(result.category).toBe('conflict');
    expect(result.conditions.map((condition) => condition.kind)).toEqual([
      'invariant-violation',
      'timed-out',
    ]);
    expect(result.pairs[1]).toEqual({
      withRuleId: 'r0003-slow',
      timedOut: true,
    });
  });

  it('単独の違反と、組み合わせで初めて無効になったルールは競合', () => {
    const single = classifyRule(
      input({
        single: stats(['r0002-new'], {
          violations: ['new-only/seed-0: card-conservation: action=3'],
          disabledRuleIds: ['r0002-new'],
        }),
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            disabledRuleIds: ['r0002-new'],
          }),
        },
      }),
    );
    expect(single.category).toBe('conflict');
    // 単独でも無効になっているので、組み合わせの無効は数えない。
    expect(single.conditions.map((condition) => condition.kind)).toEqual([
      'invariant-violation',
      'rule-disabled',
    ]);

    const pair = classifyRule(
      input({
        pairs: {
          'r0001-old': stats(['r0001-old', 'r0002-new'], {
            disabledRuleIds: ['r0001-old'],
          }),
        },
      }),
    );
    expect(pair.conditions).toEqual([
      expect.objectContaining({
        kind: 'rule-disabled',
        withRuleId: 'r0001-old',
      }),
    ]);
  });

  it('main の版から語彙が変わった既存のルールは、ほかの区分より優先して意味の変更', () => {
    const result = classifyRule(
      input({
        vocabulary: vocabulary({
          hooks: ['afterPlay'],
          effects: ['clearField', 'skipTurns'],
        }),
        baseVocabulary: vocabulary({
          hooks: ['afterPlay', 'afterPass'],
          effects: ['clearField'],
        }),
      }),
    );
    expect(result.category).toBe('semantic-change');
    expect(result.existing).toBe(true);
    expect(
      result.conditions
        .filter((condition) => condition.category === 'semantic-change')
        .map((condition) => condition.detail),
    ).toEqual(['hooks: +[] -[afterPass]', 'effects: +[skipTurns] -[]']);
    // 当たった条件はすべて残す。
    expect(result.conditions.map((condition) => condition.category)).toContain(
      'new-vocabulary',
    );
  });

  it('main の版と同じ語彙なら意味の変更にならない。読み込めなければ意味の変更', () => {
    const same = classifyRule(
      input({
        baseVocabulary: vocabulary({
          hooks: ['afterPlay'],
          effects: ['clearField'],
        }),
      }),
    );
    expect(same.category).toBe('routine');
    expect(same.existing).toBe(true);
    expect(classifyRule(input({ baseVocabulary: null })).existing).toBe(false);
    expect(
      classifyRule(input({ baseVocabulary: 'unavailable' })).category,
    ).toBe('semantic-change');
  });
});

describe('シミュレーションつきの判定', () => {
  const left = module('r0001-left', {
    afterPlay: () => [{ type: 'reverseTurnOrder' }],
  });
  const right = module('r0002-right', {
    afterPlay: () => [{ type: 'reverseTurnOrder' }],
  });
  const quiet = module('r0003-quiet', {
    afterPass: () => [{ type: 'announce', messageKey: 'passed' }],
  });
  const rules = [left, right, quiet].map((rule) => ({
    module: rule,
    source: '',
  }));

  it('同じ入力なら、いつも同じ区分と根拠を返す', () => {
    const run = () =>
      classifyRules({
        rules,
        targets: ['r0001-left', 'r0003-quiet'],
        games: 2,
        gamesPerSet: 1,
        seeds: 1,
        thresholds: DEFAULT_THRESHOLDS,
        timeBudgetMs: Number.POSITIVE_INFINITY,
      }).classifications;
    const first = run();
    expect(run()).toEqual(first);
    expect(first[0]).toMatchObject({
      ruleId: 'r0001-left',
      category: 'conflict',
    });
    expect(first[0]!.vocabulary.effects).toEqual({
      reverseTurnOrder: ['observed'],
    });
    expect(first[0]!.vocabulary.hooks).toEqual({
      afterPlay: ['registered'],
    });
    expect(first[1]).toMatchObject({
      ruleId: 'r0003-quiet',
      category: 'new-vocabulary',
    });
  }, 20_000);

  it('時間の上限を超えた組み合わせは時間切れとして競合にする', () => {
    let clock = 0;
    const [result] = classifyRules({
      rules,
      targets: ['r0003-quiet'],
      games: 1,
      gamesPerSet: 1,
      seeds: 1,
      thresholds: DEFAULT_THRESHOLDS,
      timeBudgetMs: 10,
      now: () => (clock += 6),
    }).classifications;
    expect(result!.pairs.some((pair) => pair.timedOut)).toBe(true);
    expect(result!.conditions.map((condition) => condition.kind)).toContain(
      'timed-out',
    );
  });

  it('全ルールの集計では、組み合わせを向きによらず 1 回だけ数える', () => {
    const run = classifyRules({
      rules,
      targets: ['r0001-left', 'r0002-right', 'r0003-quiet'],
      games: 2,
      gamesPerSet: 1,
      seeds: 1,
      thresholds: DEFAULT_THRESHOLDS,
      timeBudgetMs: Number.POSITIVE_INFINITY,
    });
    const summary = summarizeAll(run.classifications);
    expect(summary.rules).toBe(3);
    expect(summary.pairs.total).toBe(3);
    expect(summary.pairs.crossRuleConflict).toBe(1);
    expect(summary.byCategory.conflict).toBeGreaterThanOrEqual(2);
  });
});
