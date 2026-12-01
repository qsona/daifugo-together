import { describe, expect, it } from 'vitest';

import { createDeck, type Card } from '../cards/card.js';
import { startGame } from '../game/start-game.js';
import type {
  EngineEvent,
  GameConfig,
  GameState,
  GameTransition,
} from '../game/types.js';
import { seedRng } from '../rng/rng.js';
import type { RuleRuntime } from '../rules/chain.js';
import type { Effect, RuleChainEntry, RuleModule } from '../rules/contract.js';
import { createInProcessRuleChainPort } from '../rules/in-process.js';
import { reduceGame } from './reducer.js';

// 選択の要求を探す下見(contract v2 のルールがあるチェーンだけで走る)の中で
// 効果が却下されても、ルールは黙って無効にならず、本実行で v2 のルールが
// ないチェーンと同じ形で記録されることを固定する。

const seats = ['p1', 'p2', 'p3', 'p4'];
const BOGUS = { type: 'bogus' } as unknown as Effect;

function card(id: string): Card {
  const found = createDeck().find((candidate) => candidate.id === id);
  if (!found) throw new Error(`Missing card ${id}`);
  return found;
}

function meta(
  ruleId: string,
  contractVersion: 1 | 2,
  messages: Record<string, string> = {},
): RuleModule['meta'] {
  return {
    ruleId,
    name: ruleId,
    description: `${ruleId} fixture`,
    kind: 'original',
    proposalId: ruleId,
    contractVersion,
    messages,
  };
}

function badAfterPlay(contractVersion: 1 | 2): RuleModule {
  return {
    meta: meta('r-bad', contractVersion),
    hooks: { afterPlay: () => [BOGUS] },
  };
}

function badOnGameStart(contractVersion: 1 | 2): RuleModule {
  return {
    meta: meta('r-bad', contractVersion),
    hooks: { onGameStart: () => [BOGUS] },
  };
}

const noopV2: RuleModule = {
  meta: meta('r-noop-v2', 2),
  hooks: { afterPlay: () => [], onGameStart: () => [] },
};

const afterPlayChooser: RuleModule = {
  meta: meta('r-chooser', 2, { choose: 'カードを選んでください' }),
  hooks: {
    afterPlay(_context, _play, input) {
      if (input?.kind === 'cards') {
        return [
          {
            type: 'moveCards',
            from: { kind: 'hand', player: 'p1' },
            to: { kind: 'discard' },
            cards: { kind: 'specific', cardIds: [...input.cardIds] },
          },
        ];
      }
      return [
        {
          type: 'requestChoice',
          player: 'p1',
          choiceId: 'pick',
          from: { kind: 'hand', player: 'p1' },
          cards: { kind: 'all' },
          count: 1,
          messageKey: 'choose',
        },
      ];
    },
  },
};

const gameStartChooser: RuleModule = {
  meta: meta('r-chooser', 2, { choose: 'カードを選んでください' }),
  hooks: {
    onGameStart(_context, input) {
      if (input?.kind === 'cards') {
        return [
          {
            type: 'moveCards',
            from: { kind: 'hand', player: 'p1' },
            to: { kind: 'discard' },
            cards: { kind: 'specific', cardIds: [...input.cardIds] },
          },
        ];
      }
      return [
        {
          type: 'requestChoice',
          player: 'p1',
          choiceId: 'pick',
          from: { kind: 'hand', player: 'p1' },
          cards: { kind: 'all' },
          count: 1,
          messageKey: 'choose',
        },
      ];
    },
  },
};

function fixture(modules: RuleModule[]): {
  config: GameConfig;
  state: GameState;
  runtime: RuleRuntime;
  disabledRuleIds: () => string[];
} {
  const entries: RuleChainEntry[] = modules.map((module, position) => ({
    ruleId: module.meta.ruleId,
    name: module.meta.name,
    position,
    priority: { score: 0, activatedAt: position, ruleId: module.meta.ruleId },
    bundleHash: `preview-${String(position)}`,
    contractVersion: module.meta.contractVersion,
  }));
  const port = createInProcessRuleChainPort(modules);
  return {
    config: {
      gameIndex: 0,
      seats,
      gameSeed: 'preview-rejection',
      ruleChain: entries,
    },
    state: {
      public: {
        phase: 'awaitingPlay',
        direction: 1,
        turn: 'p1',
        field: { passedSinceLastPlay: [] },
        discard: [],
        standingsTaken: [],
        history: [],
        firedRules: [],
        turnCount: 0,
      },
      private: {
        excluded: [],
        memory: {},
        rng: seedRng('preview-rejection'),
        hookCalls: {},
      },
      players: {
        p1: {
          id: 'p1',
          hand: [card('S10'), card('H03'), card('H04')],
          status: 'active',
          skipCount: 0,
        },
        p2: { id: 'p2', hand: [card('S05')], status: 'active', skipCount: 0 },
        p3: { id: 'p3', hand: [card('S06')], status: 'active', skipCount: 0 },
        p4: { id: 'p4', hand: [card('S07')], status: 'active', skipCount: 0 },
      },
    },
    runtime: { port, setHistory: [], setMemory: {} },
    disabledRuleIds: () => [...(port.disabledRuleIds?.() ?? [])],
  };
}

function rejections(transition: GameTransition): EngineEvent[] {
  return transition.events.filter(({ type }) => type === 'effectRejected');
}

const expectedRejection = (
  hook: 'afterPlay' | 'onGameStart',
): EngineEvent[] => [
  {
    type: 'effectRejected',
    hook,
    ruleId: 'r-bad',
    // 不正な効果は、イベントでは固定の告知に置き換えて記録される。
    effect: { type: 'announce', messageKey: 'engine.invalid-effect-payload' },
    resolution: 'rejected',
    conflictKey: null,
    detail: { reason: 'invalid-payload' },
  },
];

function playTen(modules: RuleModule[]) {
  const { config, state, runtime, disabledRuleIds } = fixture(modules);
  const transition = reduceGame(
    config,
    state,
    { type: 'play', player: 'p1', cards: ['S10'] },
    runtime,
  );
  return { transition, disabled: disabledRuleIds() };
}

function start(modules: RuleModule[]) {
  const { config, runtime, disabledRuleIds } = fixture(modules);
  const transition = startGame(config, runtime);
  return {
    config,
    runtime,
    transition,
    disabled: disabledRuleIds(),
    disabledRuleIds,
  };
}

describe('選択の要求を探す下見の中の却下', () => {
  it('afterPlay: v2 のルールがあるチェーンでも、ないチェーンと同じ却下を記録する', () => {
    const withoutV2 = playTen([badAfterPlay(1)]);
    const withV2 = playTen([badAfterPlay(1), noopV2]);
    const badIsV2 = playTen([badAfterPlay(2)]);

    expect(rejections(withoutV2.transition)).toEqual(
      expectedRejection('afterPlay'),
    );
    expect(rejections(withV2.transition)).toEqual(
      rejections(withoutV2.transition),
    );
    expect(rejections(badIsV2.transition)).toEqual(
      rejections(withoutV2.transition),
    );
    for (const run of [withoutV2, withV2, badIsV2]) {
      expect(run.disabled).toEqual(['r-bad']);
      expect(run.transition.rejections).toEqual([]);
    }
    // 無操作の v2 のルール自身の呼び出し回数(hookCalls)以外は同じになる。
    expect(withV2.transition.state.public).toEqual(
      withoutV2.transition.state.public,
    );
    expect(withV2.transition.state.players).toEqual(
      withoutV2.transition.state.players,
    );
  });

  it('onGameStart: v2 のルールがあるチェーンでも、ないチェーンと同じ却下を記録する', () => {
    const withoutV2 = start([badOnGameStart(1)]);
    const withV2 = start([badOnGameStart(1), noopV2]);

    expect(rejections(withoutV2.transition)).toEqual(
      expectedRejection('onGameStart'),
    );
    expect(rejections(withV2.transition)).toEqual(
      rejections(withoutV2.transition),
    );
    expect(withoutV2.disabled).toEqual(['r-bad']);
    expect(withV2.disabled).toEqual(['r-bad']);
    // 無操作の v2 のルール自身の呼び出し回数(hookCalls)以外は同じになる。
    expect(withV2.transition.state.public).toEqual(
      withoutV2.transition.state.public,
    );
    expect(withV2.transition.state.players).toEqual(
      withoutV2.transition.state.players,
    );
  });

  it('afterPlay: 選択の応答のあと、残りのルールの下見でも同じ却下を記録する', () => {
    const { config, state, runtime, disabledRuleIds } = fixture([
      afterPlayChooser,
      badAfterPlay(1),
    ]);
    const played = reduceGame(
      config,
      state,
      { type: 'play', player: 'p1', cards: ['S10'] },
      runtime,
    );
    expect(played.state.private.pendingChoice).toMatchObject({
      ruleId: 'r-chooser',
    });
    expect(rejections(played)).toEqual([]);
    expect(disabledRuleIds()).toEqual([]);

    const answered = reduceGame(
      config,
      played.state,
      { type: 'ruleInput', player: 'p1', choiceId: 'pick', cardIds: ['H03'] },
      runtime,
    );
    expect(answered.rejections).toEqual([]);
    expect(rejections(answered)).toEqual(expectedRejection('afterPlay'));
    expect(disabledRuleIds()).toEqual(['r-bad']);
  });

  it('onGameStart: 選択の応答のあと、残りのルールの下見でも同じ却下を記録する', () => {
    const { config, runtime, transition, disabled, disabledRuleIds } = start([
      gameStartChooser,
      badOnGameStart(1),
    ]);
    expect(transition.state.private.pendingChoice).toMatchObject({
      ruleId: 'r-chooser',
      hook: 'onGameStart',
    });
    expect(rejections(transition)).toEqual([]);
    expect(disabled).toEqual([]);

    const option = transition.state.private.pendingChoice?.optionCardIds?.[0];
    expect(option).toBeDefined();
    const answered = reduceGame(
      config,
      transition.state,
      {
        type: 'ruleInput',
        player: 'p1',
        choiceId: 'pick',
        cardIds: [option ?? ''],
      },
      runtime,
    );
    expect(answered.rejections).toEqual([]);
    expect(rejections(answered)).toEqual(expectedRejection('onGameStart'));
    expect(disabledRuleIds()).toEqual(['r-bad']);
  });

  it('追加の要求がない「同時」の選択の要求は、本実行で不正な効果として記録する', () => {
    const lonely: RuleModule = {
      meta: meta('r-bad', 2, { choose: 'カードを選んでください' }),
      hooks: {
        afterPlay: () => [
          {
            type: 'requestChoice',
            player: 'p2',
            choiceId: 'pick',
            from: { kind: 'hand', player: 'p2' },
            cards: { kind: 'all' },
            count: 1,
            messageKey: 'choose',
            additionalChoices: [],
            simultaneous: true,
          },
        ],
      },
    };
    const run = playTen([lonely]);
    expect(rejections(run.transition)).toMatchObject([
      {
        ruleId: 'r-bad',
        hook: 'afterPlay',
        resolution: 'rejected',
        detail: { reason: 'invalid-payload' },
      },
    ]);
    expect(run.disabled).toEqual(['r-bad']);
    expect(run.transition.state.public.phase).toBe('awaitingPlay');
  });

  it('下見で選択肢が足りなかった要求は、本実行で下見と同じ理由で記録する', () => {
    const greedy: RuleModule = {
      meta: meta('r-bad', 2, { choose: 'カードを選んでください' }),
      hooks: {
        afterPlay: () => [
          {
            type: 'requestChoice',
            player: 'p2',
            choiceId: 'pick',
            from: { kind: 'hand', player: 'p2' },
            cards: { kind: 'all' },
            count: 3,
            messageKey: 'choose',
          },
        ],
      },
    };
    const run = playTen([greedy]);
    expect(rejections(run.transition)).toMatchObject([
      {
        ruleId: 'r-bad',
        resolution: 'rejected',
        detail: { reason: 'insufficient-choice-options' },
      },
    ]);
    expect(run.disabled).toEqual(['r-bad']);
  });
});
