import {
  EFFECT_TYPES,
  MINI_GAME_IDS,
  RULE_HOOK_NAMES,
  RULE_INPUT_KINDS,
  type RuleModule,
} from '@daifugo/core';

import type { RunMetrics } from './metrics.js';
import { simulateModules, simulationViolations } from './runner.js';

/**
 * ルールの PR の区分(工場の要素 11)。複数に当たるときは、この並びの前を優先する。
 */
export const RULE_CATEGORIES = [
  'semantic-change',
  'new-vocabulary',
  'conflict',
  'routine',
] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

export const RULE_CATEGORY_LABELS: Record<RuleCategory, string> = {
  'semantic-change': '意味の変更',
  'new-vocabulary': '新しい語彙',
  conflict: '競合',
  routine: '定型',
};

export const VOCABULARY_DIMENSIONS = [
  'hooks',
  'effects',
  'inputKinds',
  'miniGames',
  'engineFeatures',
] as const;
export type VocabularyDimension = (typeof VOCABULARY_DIMENSIONS)[number];

/**
 * 語彙をどこから知ったか。
 * registered: ルールが実際に登録したフックと、meta.engineFeatures(エンジンが読む宣言)。
 * observed: シミュレーションで実際に出した効果と、選択の要求。
 * source: コンパイル後のルールのコードに、語彙の文字列が書かれていた(20 ゲームで
 * 一度も出なかった語彙を拾うための補い。誤検出は承認が増える側に倒れる)。
 */
export type VocabularySource = 'registered' | 'observed' | 'source';

export type Vocabulary = Record<
  VocabularyDimension,
  Record<string, VocabularySource[]>
>;

export interface ClassificationThresholds {
  /** 発動の割合(0〜1)が、単独のときからこれより大きく変わったら競合。 */
  fireRateDelta: number;
  /**
   * 組み合わせたときの平均手数が、2 本それぞれの単独の平均手数の範囲から、
   * この割合より外に出たら競合。
   */
  turnsRatio: number;
  /**
   * 競合の解決として数えるもの。cross-rule: 2 本以上のルールが関わった組だけ。
   * server-definition: サーバーの conflict_events と同じ(1 本のルールの中で
   * 後の効果が前の効果を上書きした組なども含む)。
   */
  conflictBasis: 'cross-rule' | 'server-definition';
}

/**
 * 初期値。根拠は PRD(2026-12-01-factory-rule-classification.md)の実装記録。
 * 同じルールを単独で、別々の seed で 21 ゲーム(3 ゲーム × 7 セット)ずつ回したときの
 * 揺れ(ルールを足さなくても出る差)を 29 本 × 5 seed で測り、1 本の外れ値を除いた
 * 最大値(発動の割合 0.238、手数 8.5%)を超える値に置いた。
 */
export const DEFAULT_THRESHOLDS: ClassificationThresholds = {
  fireRateDelta: 0.3,
  turnsRatio: 0.1,
  conflictBasis: 'cross-rule',
};

export const DEFAULT_GAMES = 20;
/**
 * 本番の 1 セットと同じ 3 ゲーム。前のゲームの結果を見るルール(都落ち、下剋上など)は、
 * 1 ゲームだけのセットでは一度も発動しない。
 */
export const DEFAULT_GAMES_PER_SET = 3;
export const DEFAULT_SEEDS = 1;
/** PR の検査の枠(10 分)から、準備と後処理の時間を引いたもの。 */
export const DEFAULT_TIME_BUDGET_MS = 540_000;

export function emptyVocabulary(): Vocabulary {
  return {
    hooks: {},
    effects: {},
    inputKinds: {},
    miniGames: {},
    engineFeatures: {},
  };
}

function add(
  vocabulary: Vocabulary,
  dimension: VocabularyDimension,
  value: string,
  source: VocabularySource,
) {
  const sources = (vocabulary[dimension][value] ??= []);
  if (!sources.includes(source)) sources.push(source);
}

export function mergeVocabulary(...vocabularies: Vocabulary[]): Vocabulary {
  const merged = emptyVocabulary();
  for (const vocabulary of vocabularies) {
    for (const dimension of VOCABULARY_DIMENSIONS) {
      for (const [value, sources] of Object.entries(vocabulary[dimension])) {
        for (const source of sources) add(merged, dimension, value, source);
      }
    }
  }
  return normalizeVocabulary(merged);
}

function normalizeVocabulary(vocabulary: Vocabulary): Vocabulary {
  const order: VocabularySource[] = ['registered', 'observed', 'source'];
  return Object.fromEntries(
    VOCABULARY_DIMENSIONS.map((dimension) => [
      dimension,
      Object.fromEntries(
        Object.entries(vocabulary[dimension])
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([value, sources]) => [
            value,
            [...sources].sort(
              (left, right) => order.indexOf(left) - order.indexOf(right),
            ),
          ]),
      ),
    ]),
  ) as Vocabulary;
}

/** ルールが実際に登録したフックと、エンジン機能の宣言。 */
export function registeredVocabulary(module: RuleModule): Vocabulary {
  const vocabulary = emptyVocabulary();
  const hookNames: readonly string[] = RULE_HOOK_NAMES;
  for (const [hook, implementation] of Object.entries(module.hooks)) {
    if (hookNames.includes(hook) && typeof implementation === 'function') {
      add(vocabulary, 'hooks', hook, 'registered');
    }
  }
  for (const feature of module.meta.engineFeatures ?? []) {
    add(vocabulary, 'engineFeatures', feature, 'registered');
  }
  return normalizeVocabulary(vocabulary);
}

/** シミュレーションで、そのルールが実際に出した効果と選択の要求。 */
export function observedVocabulary(
  ruleId: string,
  metrics: readonly RunMetrics[],
): Vocabulary {
  const vocabulary = emptyVocabulary();
  for (const run of metrics) {
    const rule = run.rules[ruleId];
    if (!rule) continue;
    for (const effect of Object.keys(rule.effects)) {
      add(vocabulary, 'effects', effect, 'observed');
    }
    for (const kind of Object.keys(rule.inputKinds)) {
      add(vocabulary, 'inputKinds', kind, 'observed');
    }
    for (const miniGame of Object.keys(rule.miniGames)) {
      add(vocabulary, 'miniGames', miniGame, 'observed');
    }
  }
  return normalizeVocabulary(vocabulary);
}

function literals(source: string, pattern: RegExp): Set<string> {
  return new Set([...source.matchAll(pattern)].map((match) => match[1]!));
}

/**
 * コンパイル後のルールのコードから、語彙の文字列を拾う。
 * 効果: `type: '<効果>'`。入力の種類: `kind: '<種類>'` または `kind === '<種類>'`。
 * ミニゲーム: id の文字列そのもの。エンジン機能は meta の宣言だけを見る。
 */
export function sourceVocabulary(source: string): Vocabulary {
  const vocabulary = emptyVocabulary();
  const effectTypes: readonly string[] = EFFECT_TYPES;
  for (const value of literals(
    source,
    /\btype\s*:\s*['"`]([A-Za-z]+)['"`]/gu,
  )) {
    if (effectTypes.includes(value))
      add(vocabulary, 'effects', value, 'source');
  }
  const inputKinds: readonly string[] = RULE_INPUT_KINDS;
  for (const value of literals(
    source,
    /\bkind\s*(?::|[!=]==?)\s*['"`]([A-Za-z]+)['"`]/gu,
  )) {
    if (inputKinds.includes(value)) {
      add(vocabulary, 'inputKinds', value, 'source');
    }
  }
  const miniGames: readonly string[] = MINI_GAME_IDS;
  for (const value of literals(source, /['"`]([a-z0-9_]+)['"`]/gu)) {
    if (miniGames.includes(value)) {
      add(vocabulary, 'miniGames', value, 'source');
      add(
        vocabulary,
        'inputKinds',
        value === 'binary_quiz_race' ? 'miniGameMultiResult' : 'miniGameResult',
        'source',
      );
    }
  }
  return normalizeVocabulary(vocabulary);
}

/** 単独、または 2 本で回した結果を、seed をまたいで足し合わせたもの。 */
export interface SimulationStats {
  ruleIds: string[];
  completedGames: number;
  avgTurnsPerGame: number;
  fireRates: Record<string, number>;
  conflicts: {
    /** サーバーの conflict_events と同じ基準で数えた組の数。 */
    serverDefinition: number;
    /** そのうち 2 本以上のルールが関わった組の数。 */
    crossRule: number;
    /** crossRule の組の中の、解決の内訳(採用・重複・却下など)の件数。 */
    crossRuleResolutions: Record<string, number>;
    /** crossRule の組(上位 5 件まで)。 */
    examples: {
      hook: string;
      keyKind: string;
      adoptedRuleId: string;
      count: number;
      resolutions: Record<string, number>;
    }[];
  };
  violations: string[];
  /** 実行の途中でエンジンが無効にしたルール(seed をまたいだ和)。 */
  disabledRuleIds: string[];
  metrics: RunMetrics[];
}

export function simulateStats(options: {
  modules: readonly RuleModule[];
  /** seed 1 つあたりのゲームの数。セットの数は games / gamesPerSet の切り上げ。 */
  games: number;
  gamesPerSet: number;
  seeds: number;
}): SimulationStats {
  const ruleIds = options.modules.map((module) => module.meta.ruleId);
  const metrics: RunMetrics[] = [];
  const violations: string[] = [];
  for (let seed = 0; seed < options.seeds; seed += 1) {
    const run = simulateModules({
      modules: options.modules,
      games: Math.ceil(options.games / options.gamesPerSet),
      gamesPerSet: options.gamesPerSet,
      seed: `classify:${String(seed)}`,
    });
    metrics.push(run.metrics);
    violations.push(
      ...simulationViolations([
        {
          configuration: ruleIds.length > 1 ? 'pair' : 'new-only',
          seed: String(seed),
          ...run,
        },
      ]),
    );
  }
  const completedGames = metrics.reduce(
    (sum, run) => sum + run.completedGames,
    0,
  );
  const turns = metrics.reduce(
    (sum, run) => sum + run.avgTurnsPerGame * run.completedGames,
    0,
  );
  const crossRuleResolutions: Record<string, number> = {};
  const examples = new Map<
    string,
    SimulationStats['conflicts']['examples'][number]
  >();
  for (const run of metrics) {
    for (const group of run.conflicts.groups) {
      if (!group.crossRule) continue;
      for (const [status, count] of Object.entries(group.resolutions)) {
        crossRuleResolutions[status] =
          (crossRuleResolutions[status] ?? 0) + count;
      }
      const key = `${group.hook}\u0000${group.keyKind}\u0000${group.adoptedRuleId}`;
      const example = examples.get(key) ?? {
        hook: group.hook,
        keyKind: group.keyKind,
        adoptedRuleId: group.adoptedRuleId,
        count: 0,
        resolutions: {},
      };
      example.count += group.count;
      for (const [status, count] of Object.entries(group.resolutions)) {
        example.resolutions[status] =
          (example.resolutions[status] ?? 0) + count;
      }
      examples.set(key, example);
    }
  }
  return {
    ruleIds,
    completedGames,
    avgTurnsPerGame: completedGames === 0 ? 0 : turns / completedGames,
    fireRates: Object.fromEntries(
      ruleIds.map((ruleId) => [
        ruleId,
        completedGames === 0
          ? 0
          : metrics.reduce(
              (sum, run) => sum + (run.rules[ruleId]?.firedGames ?? 0),
              0,
            ) / completedGames,
      ]),
    ),
    conflicts: {
      serverDefinition: metrics.reduce(
        (sum, run) => sum + run.conflicts.total,
        0,
      ),
      crossRule: metrics.reduce((sum, run) => sum + run.conflicts.crossRule, 0),
      crossRuleResolutions: Object.fromEntries(
        Object.entries(crossRuleResolutions).sort(([left], [right]) =>
          left < right ? -1 : 1,
        ),
      ),
      examples: [...examples]
        .sort(([leftKey, left], [rightKey, right]) =>
          right.count !== left.count
            ? right.count - left.count
            : leftKey < rightKey
              ? -1
              : 1,
        )
        .slice(0, 5)
        .map(([, example]) => example),
    },
    violations,
    disabledRuleIds: [
      ...new Set(metrics.flatMap((run) => run.disabledRuleIds)),
    ].sort(),
    metrics,
  };
}

export interface ClassificationCondition {
  category: Exclude<RuleCategory, 'routine'>;
  /** 当たった条件の種類。 */
  kind:
    | 'base-unavailable'
    | 'vocabulary-changed'
    | 'new-vocabulary'
    | 'conflict-resolution'
    | 'fire-rate-shift'
    | 'game-length-shift'
    | 'invariant-violation'
    | 'rule-disabled'
    | 'timed-out';
  detail: string;
  withRuleId?: string;
}

export interface PairEvidence {
  withRuleId: string;
  timedOut: boolean;
  completedGames?: number;
  avgTurnsPerGame?: { pair: number; rule: number; with: number };
  fireRate?: {
    rule: { pair: number; single: number };
    with: { pair: number; single: number };
  };
  conflicts?: SimulationStats['conflicts'];
  violations?: string[];
  disabledRuleIds?: string[];
}

export interface RuleClassification {
  ruleId: string;
  category: RuleCategory;
  categoryLabel: string;
  /** main に同じルールがあるか。main と比べなかったときは null。 */
  existing: boolean | null;
  conditions: ClassificationCondition[];
  vocabulary: Vocabulary;
  single: {
    completedGames: number;
    avgTurnsPerGame: number;
    fireRate: number;
    violations: string[];
    disabledRuleIds: string[];
  };
  pairs: PairEvidence[];
}

export interface ClassifyInput {
  ruleId: string;
  /** 対象のルールの語彙(登録・観測・コードの和)。 */
  vocabulary: Vocabulary;
  /** main にあるほかのルールの語彙(ルールごと)。 */
  baselineVocabularies: Record<string, Vocabulary>;
  /**
   * main の版の語彙。undefined: main と比べない。null: main にない(新しいルール)。
   * 'unavailable': main にあるが読み込めなかった。
   */
  baseVocabulary?: Vocabulary | null | 'unavailable';
  single: SimulationStats;
  singles: Record<string, SimulationStats>;
  /** ほかのルールごとの、2 本で回した結果。null は時間内に回せなかったもの。 */
  pairs: Record<string, SimulationStats | null>;
  thresholds: ClassificationThresholds;
}

function vocabularyKeys(
  vocabulary: Vocabulary,
  dimension: VocabularyDimension,
) {
  return Object.keys(vocabulary[dimension]);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** 区分を決める。モデルも時計も使わない純粋な関数。 */
export function classifyRule(input: ClassifyInput): RuleClassification {
  const conditions: ClassificationCondition[] = [];

  if (input.baseVocabulary === 'unavailable') {
    conditions.push({
      category: 'semantic-change',
      kind: 'base-unavailable',
      detail: 'main の版を読み込めなかったので、変わったものとして扱う',
    });
  } else if (input.baseVocabulary) {
    for (const dimension of VOCABULARY_DIMENSIONS) {
      const before = new Set(vocabularyKeys(input.baseVocabulary, dimension));
      const after = new Set(vocabularyKeys(input.vocabulary, dimension));
      const added = [...after].filter((value) => !before.has(value));
      const removed = [...before].filter((value) => !after.has(value));
      if (added.length > 0 || removed.length > 0) {
        conditions.push({
          category: 'semantic-change',
          kind: 'vocabulary-changed',
          detail: `${dimension}: +[${added.join(', ')}] -[${removed.join(', ')}]`,
        });
      }
    }
  }

  const baseline = mergeVocabulary(
    ...Object.entries(input.baselineVocabularies)
      .filter(([ruleId]) => ruleId !== input.ruleId)
      .map(([, vocabulary]) => vocabulary),
  );
  for (const dimension of VOCABULARY_DIMENSIONS) {
    const known = new Set(vocabularyKeys(baseline, dimension));
    for (const [value, sources] of Object.entries(
      input.vocabulary[dimension],
    )) {
      if (!known.has(value)) {
        conditions.push({
          category: 'new-vocabulary',
          kind: 'new-vocabulary',
          detail: `${dimension}: ${value} (${sources.join('+')})`,
        });
      }
    }
  }

  // 単独で壊れるルールは、組み合わせより前に人が見るべきなので、安全側で競合に入れる。
  if (input.single.violations.length > 0) {
    conditions.push({
      category: 'conflict',
      kind: 'invariant-violation',
      detail: `単独: ${input.single.violations.slice(0, 3).join(' / ')}`,
    });
  }
  if (input.single.disabledRuleIds.includes(input.ruleId)) {
    conditions.push({
      category: 'conflict',
      kind: 'rule-disabled',
      detail: '単独の実行の途中で、エンジンがこのルールを無効にした',
    });
  }

  const pairs: PairEvidence[] = [];
  for (const withRuleId of Object.keys(input.pairs).sort()) {
    const pair = input.pairs[withRuleId];
    if (!pair) {
      pairs.push({ withRuleId, timedOut: true });
      conditions.push({
        category: 'conflict',
        kind: 'timed-out',
        detail: '時間内に組み合わせを回せなかった(安全側で競合とする)',
        withRuleId,
      });
      continue;
    }
    const other = input.singles[withRuleId];
    const evidence: PairEvidence = {
      withRuleId,
      timedOut: false,
      completedGames: pair.completedGames,
      avgTurnsPerGame: {
        pair: round(pair.avgTurnsPerGame),
        rule: round(input.single.avgTurnsPerGame),
        with: round(other?.avgTurnsPerGame ?? 0),
      },
      fireRate: {
        rule: {
          pair: round(pair.fireRates[input.ruleId] ?? 0),
          single: round(input.single.fireRates[input.ruleId] ?? 0),
        },
        with: {
          pair: round(pair.fireRates[withRuleId] ?? 0),
          single: round(other?.fireRates[withRuleId] ?? 0),
        },
      },
      conflicts: pair.conflicts,
      violations: pair.violations,
      disabledRuleIds: pair.disabledRuleIds,
    };
    pairs.push(evidence);
    // 単独では無効にならなかったのに、組み合わせで無効になったルール。
    for (const ruleId of pair.disabledRuleIds) {
      const alone =
        ruleId === input.ruleId ? input.single : input.singles[withRuleId];
      if (alone?.disabledRuleIds.includes(ruleId)) continue;
      conditions.push({
        category: 'conflict',
        kind: 'rule-disabled',
        detail: `組み合わせの実行の途中で、エンジンが ${ruleId} を無効にした`,
        withRuleId,
      });
    }
    if (pair.violations.length > 0) {
      conditions.push({
        category: 'conflict',
        kind: 'invariant-violation',
        detail: pair.violations.slice(0, 3).join(' / '),
        withRuleId,
      });
    }
    if (
      input.thresholds.conflictBasis === 'server-definition'
        ? pair.conflicts.serverDefinition > 0
        : pair.conflicts.crossRule > 0
    ) {
      conditions.push({
        category: 'conflict',
        kind: 'conflict-resolution',
        detail: `2 本が関わった解決 ${String(pair.conflicts.crossRule)} 組(${Object.entries(
          pair.conflicts.crossRuleResolutions,
        )
          .map(([status, count]) => `${status} ${String(count)}`)
          .join(
            ', ',
          )}) / conflict_events 基準 ${String(pair.conflicts.serverDefinition)} 組`,
        withRuleId,
      });
    }
    for (const [ruleId, rates] of [
      [input.ruleId, evidence.fireRate!.rule],
      [withRuleId, evidence.fireRate!.with],
    ] as const) {
      if (
        Math.abs(rates.pair - rates.single) > input.thresholds.fireRateDelta
      ) {
        conditions.push({
          category: 'conflict',
          kind: 'fire-rate-shift',
          detail: `${ruleId} の発動の割合 ${String(rates.single)} → ${String(rates.pair)}`,
          withRuleId,
        });
      }
    }
    const turns = evidence.avgTurnsPerGame!;
    const low =
      Math.min(turns.rule, turns.with) * (1 - input.thresholds.turnsRatio);
    const high =
      Math.max(turns.rule, turns.with) * (1 + input.thresholds.turnsRatio);
    if (other && (turns.pair < low || turns.pair > high)) {
      conditions.push({
        category: 'conflict',
        kind: 'game-length-shift',
        detail: `平均手数 ${String(turns.pair)}(単独 ${String(turns.rule)} / ${String(turns.with)})`,
        withRuleId,
      });
    }
  }

  const category =
    RULE_CATEGORIES.find((candidate) =>
      conditions.some((condition) => condition.category === candidate),
    ) ?? 'routine';
  return {
    ruleId: input.ruleId,
    category,
    categoryLabel: RULE_CATEGORY_LABELS[category],
    existing:
      input.baseVocabulary === undefined ? null : input.baseVocabulary !== null,
    conditions,
    vocabulary: input.vocabulary,
    single: {
      completedGames: input.single.completedGames,
      avgTurnsPerGame: round(input.single.avgTurnsPerGame),
      fireRate: round(input.single.fireRates[input.ruleId] ?? 0),
      violations: input.single.violations,
      disabledRuleIds: input.single.disabledRuleIds,
    },
    pairs,
  };
}
