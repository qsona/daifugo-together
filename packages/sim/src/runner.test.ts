import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { RuleModule } from '@daifugo/core';
import { describe, expect, it } from 'vitest';

import { rule as jokersRule } from './test-fixtures/jokers-rule.js';
import { rule as sequenceRule } from './test-fixtures/sequence-rule.js';
import { rule as simRule } from './test-fixtures/sim-rule.js';
import {
  CI_AI_HARD_MS,
  isAiCompatibilityFailure,
  ruleChainEntries,
  runAiRuleSimulations,
  runRuleSimulations,
  simulationViolations,
} from './runner.js';

async function bundle(fixture: RuleModule, path: string) {
  const moduleUrl = new URL(path, import.meta.url);
  return {
    module: fixture,
    moduleUrl: moduleUrl.href,
    bundleHash: createHash('sha256')
      .update(await readFile(moduleUrl))
      .digest('hex'),
  };
}

function module(id: string, hooks: RuleModule['hooks'] = {}): RuleModule {
  return {
    meta: {
      ruleId: id,
      name: id,
      description: id,
      kind: 'original',
      proposalId: `proposal-${id}`,
      contractVersion: 1,
      messages: {},
    },
    hooks,
  };
}

describe('CX-03 simulation runner', () => {
  it('soft deadlineの部分探索はAI互換性違反にせず、異常fallbackだけを拒否する', () => {
    expect(CI_AI_HARD_MS).toBe(2_000);
    expect(isAiCompatibilityFailure('none')).toBe(false);
    expect(isAiCompatibilityFailure('partial-search')).toBe(false);
    expect(isAiCompatibilityFailure('heuristic')).toBe(true);
    expect(isAiCompatibilityFailure('engine-fallback')).toBe(true);
  });

  it('既存simulation不変条件をworker AI 4席の着手で検証する', async () => {
    const moduleUrl = new URL('./test-fixtures/sim-rule.js', import.meta.url);
    const runs = await runAiRuleSimulations({
      bundles: [
        {
          module: simRule as RuleModule,
          moduleUrl: moduleUrl.href,
          bundleHash: createHash('sha256')
            .update(await readFile(moduleUrl))
            .digest('hex'),
        },
      ],
      newRuleId: simRule.meta.ruleId,
      games: 1,
      seeds: 1,
    });

    expect(runs).toHaveLength(2);
    expect(simulationViolations(runs)).toEqual([]);
    expect(runs.every((run) => (run.aiStats?.moves ?? 0) > 0)).toBe(true);
    expect(runs.every((run) => run.aiStats?.fallbackRate === 0)).toBe(true);
  }, 20_000);

  it('new-only/allの2構成を固定seedで完走する', () => {
    const runs = runRuleSimulations({
      modules: [module('r0001-one'), module('r0002-two')],
      newRuleId: 'r0002-two',
      games: 2,
      seeds: 2,
    });

    expect(runs).toHaveLength(4);
    expect(new Set(runs.map((run) => run.configuration))).toEqual(
      new Set(['new-only', 'all']),
    );
    expect(simulationViolations(runs)).toEqual([]);
  });

  it('releaseではnew-onlyとallを別々に実行できる', () => {
    const modules = [module('r0001-one'), module('r0002-two')];
    const standalone = runRuleSimulations({
      modules,
      newRuleId: 'r0002-two',
      games: 1,
      seeds: 1,
      configurations: ['new-only'],
    });
    const all = runRuleSimulations({
      modules,
      games: 1,
      seeds: 1,
      configurations: ['all'],
    });

    expect(standalone.map((run) => run.configuration)).toEqual(['new-only']);
    expect(all.map((run) => run.configuration)).toEqual(['all']);
    expect(simulationViolations([...standalone, ...all])).toEqual([]);
  });

  it('pair構成は新しいルールともう1本だけを有効にし、順序によらず同じ結果を返す', () => {
    const modules = [
      module('r0001-one'),
      module('r0002-two'),
      module('r0003-three'),
    ];
    const forward = runRuleSimulations({
      modules,
      newRuleId: 'r0001-one',
      withRuleId: 'r0003-three',
      games: 2,
      seeds: 1,
      configurations: ['pair'],
    });
    const backward = runRuleSimulations({
      modules,
      newRuleId: 'r0003-three',
      withRuleId: 'r0001-one',
      games: 2,
      seeds: 1,
      configurations: ['pair'],
    });

    expect(forward.map((run) => run.configuration)).toEqual(['pair']);
    expect(Object.keys(forward[0]!.metrics.rules)).toEqual([
      'r0001-one',
      'r0003-three',
    ]);
    expect(backward).toEqual(forward);
    expect(() =>
      runRuleSimulations({
        modules,
        newRuleId: 'r0001-one',
        games: 1,
        seeds: 1,
        configurations: ['pair'],
      }),
    ).toThrow('pair configuration requires withRuleId');
    expect(() =>
      runRuleSimulations({
        modules,
        newRuleId: 'r0001-one',
        withRuleId: 'r0009-missing',
        games: 1,
        seeds: 1,
        configurations: ['pair'],
      }),
    ).toThrow('pair rule was not loaded: r0009-missing');
  });

  it('ルールごとの発動・効果・競合の解決とゲームの長さを数える', () => {
    const announcer = (ruleId: string) =>
      module(ruleId, {
        afterPlay() {
          return [
            { type: 'reverseTurnOrder' },
            { type: 'announce', messageKey: 'fired' },
          ];
        },
      });
    const [run] = runRuleSimulations({
      modules: [announcer('r0001-left'), announcer('r0002-right')],
      newRuleId: 'r0001-left',
      withRuleId: 'r0002-right',
      games: 2,
      seeds: 1,
      configurations: ['pair'],
    });
    const metrics = run!.metrics;

    expect(metrics.completedGames).toBe(2);
    expect(metrics.avgTurnsPerGame).toBe(run!.report.avgTurnsPerGame);
    expect(metrics.avgTurnsPerGame).toBeGreaterThan(0);
    const left = metrics.rules['r0001-left']!;
    const right = metrics.rules['r0002-right']!;
    expect(left.firedGames).toBe(2);
    expect(left.fireRate).toBe(1);
    expect(left.firings).toBeGreaterThan(0);
    expect(left.effects.reverseTurnOrder?.realized).toBeGreaterThan(0);
    // 同じ turnOrder キーで競合し、優先度の低い右側は同じ内容なので deduped。
    expect(right.effects.reverseTurnOrder?.realized).toBeGreaterThan(0);
    expect(metrics.conflicts.crossRule).toBeGreaterThan(0);
    expect(metrics.conflicts.groups[0]).toMatchObject({
      keyKind: 'turnOrder',
      ruleIds: ['r0001-left', 'r0002-right'],
      adoptedRuleId: 'r0001-left',
      crossRule: true,
    });
    expect(metrics.conflicts.groups[0]!.resolutions).toMatchObject({
      adopted: metrics.conflicts.groups[0]!.count,
      deduped: metrics.conflicts.groups[0]!.count,
    });
  });

  it('選択の要求は解決のイベントが出ないので、選択待ちの状態から入力の種類として数える', () => {
    const chooser = module('r0001-chooser', {
      afterPlay(context, play, input) {
        const player = context.game.field.current?.by;
        const hand = context.game.players.find(
          (candidate) => candidate.id === player,
        )?.hand;
        if (input || !player || !hand || hand.length === 0) return [];
        return [
          {
            type: 'requestChoice',
            player,
            choiceId: 'pick',
            from: { kind: 'hand', player },
            cards: { kind: 'all' },
            count: 1,
            messageKey: 'pick',
          },
        ];
      },
    });
    chooser.meta = {
      ...chooser.meta,
      contractVersion: 2,
      messages: { pick: '捨てるカードを選んでください' },
    };
    const [run] = runRuleSimulations({
      modules: [chooser],
      newRuleId: 'r0001-chooser',
      games: 1,
      seeds: 1,
      configurations: ['new-only'],
    });
    const metrics = run!.metrics.rules['r0001-chooser']!;

    expect(simulationViolations([run!])).toEqual([]);
    expect(metrics.effects.requestChoice?.realized).toBeGreaterThan(0);
    expect(metrics.inputKinds).toEqual({
      cards: metrics.effects.requestChoice!.realized,
    });
  });

  it('下見で却下される選択の要求を違反として数え、無効になったルールを指標に残す', () => {
    // 上がった直後の空の手札から選ばせる要求は、選択肢が足りずに却下され、
    // ルールは無効になる。以前は選択の要求を探す下見の中で却下されて記録が
    // 残らなかったが、いまは本実行で却下が記録され、invalid-effect の違反になる。
    const silent = module('r0001-silent', {
      afterPlay(context, _play, input) {
        const player = context.game.field.current?.by;
        if (input || !player) return [];
        return [
          {
            type: 'requestChoice',
            player,
            choiceId: 'pick',
            from: { kind: 'hand', player },
            cards: { kind: 'all' },
            count: 1,
            messageKey: 'missing',
          },
        ];
      },
    });
    silent.meta = { ...silent.meta, contractVersion: 2 };
    const [run] = runRuleSimulations({
      modules: [silent],
      newRuleId: 'r0001-silent',
      games: 1,
      seeds: 1,
      configurations: ['new-only'],
    });

    expect(simulationViolations([run!])).toEqual([
      expect.stringMatching(
        /^new-only\/seed-0: invalid-effect: action=\d+:r0001-silent:afterPlay:insufficient-choice-options$/u,
      ),
    ]);
    expect(run!.metrics.disabledRuleIds).toEqual(['r0001-silent']);
  });

  it('rule例外を握りつぶさずCI違反として報告する', () => {
    const runs = runRuleSimulations({
      modules: [
        module('r0001-broken', {
          onGameStart() {
            throw new Error('broken');
          },
        }),
      ],
      newRuleId: 'r0001-broken',
      games: 1,
      seeds: 1,
    });

    expect(simulationViolations(runs)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('r0001-broken/onGameStart: exception'),
      ]),
    );
  });

  it('不正Effectをsimulation不変条件違反として報告する', () => {
    const runs = runRuleSimulations({
      modules: [
        module('r0001-invalid', {
          onGameStart() {
            return [{ type: 'clearField' }];
          },
        }),
      ],
      newRuleId: 'r0001-invalid',
      games: 1,
      seeds: 1,
    });

    expect(simulationViolations(runs)).toEqual(
      expect.arrayContaining([expect.stringContaining('invalid-effect')]),
    );
  });

  it('meta.engineFeaturesをRuleChainEntryへ転記し、未宣言は省略する', () => {
    const withFeatures = module('r0001-jokers');
    withFeatures.meta = {
      ...withFeatures.meta,
      engineFeatures: ['jokers', 'sequence'],
    };
    const entries = ruleChainEntries([withFeatures, module('r0002-plain')]);
    expect(entries[0]!.engineFeatures).toEqual(['jokers', 'sequence']);
    expect(entries[1]!.engineFeatures).toBeUndefined();
    expect('engineFeatures' in entries[1]!).toBe(false);
  });

  it('engineFeatures宣言つきルールのsimulationを完走し、ジョーカー2枚が実際に配られる', () => {
    const dealtIds = new Set<string>();
    const jokers = module('r0001-jokers', {
      onGameStart(context) {
        for (const player of context.game.players) {
          for (const card of player.hand) dealtIds.add(card.id);
        }
        return [];
      },
    });
    jokers.meta = { ...jokers.meta, engineFeatures: ['jokers'] };
    const runs = runRuleSimulations({
      modules: [jokers],
      newRuleId: 'r0001-jokers',
      games: 1,
      seeds: 1,
    });
    expect(simulationViolations(runs)).toEqual([]);
    // 54 枚デッキが実際に配られている(JK0/JK1 が初期手札に存在する)。
    expect(dealtIds.has('JK0')).toBe(true);
    expect(dealtIds.has('JK1')).toBe(true);
    expect(dealtIds.size).toBe(54);
  });

  it('jokers宣言ルールでAI simulationがフォールバックせず完走する', async () => {
    const runs = await runAiRuleSimulations({
      bundles: [
        await bundle(
          jokersRule as RuleModule,
          './test-fixtures/jokers-rule.js',
        ),
      ],
      newRuleId: jokersRule.meta.ruleId,
      games: 1,
      seeds: 1,
    });
    // runAiRuleSimulations は warmup がフォールバックすると throw するため、
    // 完走そのものが warmup 非フォールバックの検証になる。
    expect(runs).toHaveLength(2);
    expect(simulationViolations(runs)).toEqual([]);
    expect(runs.every((run) => (run.aiStats?.moves ?? 0) > 0)).toBe(true);
    expect(runs.every((run) => run.aiStats?.fallbackRate === 0)).toBe(true);
  }, 20_000);

  it('sequence宣言ルール単体とjokers併用のAI simulationがフォールバックせず完走する', async () => {
    // 'new-only' 構成 = sequence 単体、'all' 構成 = sequence + jokers 併用。
    const runs = await runAiRuleSimulations({
      bundles: [
        await bundle(
          sequenceRule as RuleModule,
          './test-fixtures/sequence-rule.js',
        ),
        await bundle(
          jokersRule as RuleModule,
          './test-fixtures/jokers-rule.js',
        ),
      ],
      newRuleId: sequenceRule.meta.ruleId,
      games: 1,
      seeds: 1,
    });
    expect(runs).toHaveLength(2);
    expect(simulationViolations(runs)).toEqual([]);
    expect(runs.every((run) => (run.aiStats?.moves ?? 0) > 0)).toBe(true);
    expect(runs.every((run) => run.aiStats?.fallbackRate === 0)).toBe(true);
  }, 40_000);
});
