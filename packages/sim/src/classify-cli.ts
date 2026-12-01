import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { RuleModule } from '@daifugo/core';

import {
  classifyRule,
  DEFAULT_GAMES,
  DEFAULT_GAMES_PER_SET,
  DEFAULT_SEEDS,
  DEFAULT_THRESHOLDS,
  DEFAULT_TIME_BUDGET_MS,
  mergeVocabulary,
  observedVocabulary,
  registeredVocabulary,
  RULE_CATEGORIES,
  simulateStats,
  sourceVocabulary,
  type ClassificationThresholds,
  type ClassifyInput,
  type RuleCategory,
  type RuleClassification,
  type SimulationStats,
  type Vocabulary,
} from './classify.js';
import { defaultRulesRoot } from './cli.js';
import { loadRuleBundles, type LoadedRuleBundle } from './loader.js';

export interface RuleWithSource {
  module: RuleModule;
  /** 語彙の文字列を拾うための、実行される JavaScript のコード。 */
  source: string;
}

/** main の版。null は main にない(新しいルール)、'unavailable' は読み込めなかった。 */
export type BaseRule = RuleWithSource | null | 'unavailable';

export interface ClassificationRunOptions {
  rules: readonly RuleWithSource[];
  targets: readonly string[];
  games: number;
  gamesPerSet: number;
  seeds: number;
  thresholds: ClassificationThresholds;
  /** 対象 1 本あたりの時間の上限。超えたら、残りの組み合わせは「時間切れ」。 */
  timeBudgetMs: number;
  /** 指定すると、対象ごとに main の版と比べる。 */
  baseRules?: ReadonlyMap<string, BaseRule>;
  now?: () => number;
}

export interface ClassificationRunResult {
  classifications: RuleClassification[];
  /** 判定に使った値(基準だけを変えた再判定に使う。出力には含めない)。 */
  inputs: ClassifyInput[];
  /** 区分そのものと分けて持つ(時刻に依存する値。決定性の比較からは除く)。 */
  timing: {
    elapsedMs: number;
    /**
     * 対象ごとに、その 1 本を PR として判定したときに要るシミュレーション
     * (自分と他のルールの単独、他のルールとの組み合わせ)の実測時間の合計。
     * --all ではキャッシュが効くので、elapsedMs とは別にこれを見る。
     */
    perTargetMs: Record<string, number>;
  };
}

function pairKey(left: string, right: string): string {
  return [left, right].sort().join('\u0000');
}

export function classifyRules(
  options: ClassificationRunOptions,
): ClassificationRunResult {
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const byId = new Map(
    options.rules.map((rule) => [rule.module.meta.ruleId, rule]),
  );
  const order = options.rules.map((rule) => rule.module.meta.ruleId);
  const singles = new Map<string, SimulationStats>();
  const pairs = new Map<string, SimulationStats>();
  const durations = new Map<string, number>();
  const simulate = (
    key: string,
    cache: Map<string, SimulationStats>,
    modules: RuleModule[],
  ) => {
    const cached = cache.get(key);
    if (cached) return cached;
    const begin = now();
    const stats = simulateStats({
      modules,
      games: options.games,
      gamesPerSet: options.gamesPerSet,
      seeds: options.seeds,
    });
    durations.set(`${cache === singles ? 's' : 'p'}:${key}`, now() - begin);
    cache.set(key, stats);
    return stats;
  };
  const single = (ruleId: string) =>
    simulate(ruleId, singles, [byId.get(ruleId)!.module]);
  const staticVocabulary = (rule: RuleWithSource) =>
    mergeVocabulary(
      registeredVocabulary(rule.module),
      sourceVocabulary(rule.source),
    );

  const classifications: RuleClassification[] = [];
  const inputs: ClassifyInput[] = [];
  const perTargetMs: Record<string, number> = {};
  for (const target of options.targets) {
    const rule = byId.get(target);
    if (!rule) throw new Error(`rule was not loaded: ${target}`);
    const targetStartedAt = now();
    const overBudget = () => now() - targetStartedAt > options.timeBudgetMs;
    const others = order.filter((ruleId) => ruleId !== target);
    const targetSingle = single(target);
    const baselineVocabularies: Record<string, Vocabulary> = {};
    const singleStats: Record<string, SimulationStats> = {};
    const pairStats: Record<string, SimulationStats | null> = {};
    const usedDurations = new Set([`s:${target}`]);
    for (const other of others) {
      const otherRule = byId.get(other)!;
      if (overBudget() && !singles.has(other)) {
        // 観測できなかったルールは、登録とコードから拾える語彙だけで数える。
        baselineVocabularies[other] = staticVocabulary(otherRule);
        pairStats[other] = null;
        continue;
      }
      const otherSingle = single(other);
      usedDurations.add(`s:${other}`);
      singleStats[other] = otherSingle;
      baselineVocabularies[other] = mergeVocabulary(
        staticVocabulary(otherRule),
        observedVocabulary(other, otherSingle.metrics),
      );
      const key = pairKey(target, other);
      if (overBudget() && !pairs.has(key)) {
        pairStats[other] = null;
        continue;
      }
      pairStats[other] = simulate(
        key,
        pairs,
        order
          .filter((ruleId) => ruleId === target || ruleId === other)
          .map((ruleId) => byId.get(ruleId)!.module),
      );
      usedDurations.add(`p:${key}`);
    }
    const vocabulary = mergeVocabulary(
      staticVocabulary(rule),
      observedVocabulary(target, [
        ...targetSingle.metrics,
        ...Object.values(pairStats).flatMap((stats) => stats?.metrics ?? []),
      ]),
    );
    let baseVocabulary: Vocabulary | null | 'unavailable' | undefined;
    if (options.baseRules) {
      const base = options.baseRules.get(target) ?? null;
      if (base === null || base === 'unavailable') {
        baseVocabulary = base;
      } else {
        // main の版も、同じ seed の単独と同じ相手との組み合わせで観測する。
        const baseSingle = simulateStats({
          modules: [base.module],
          games: options.games,
          gamesPerSet: options.gamesPerSet,
          seeds: options.seeds,
        });
        // 時間の上限を超えたら、main の版の組み合わせは打ち切る(観測が減ると
        // 語彙の差が出やすくなり、意味の変更、つまり承認が要る側に倒れる)。
        const basePairs: SimulationStats[] = [];
        for (const other of others) {
          if (!pairStats[other]) continue;
          if (overBudget()) break;
          basePairs.push(
            simulateStats({
              modules: order
                .filter((ruleId) => ruleId === target || ruleId === other)
                .map((ruleId) =>
                  ruleId === target ? base.module : byId.get(ruleId)!.module,
                ),
              games: options.games,
              gamesPerSet: options.gamesPerSet,
              seeds: options.seeds,
            }),
          );
        }
        baseVocabulary = mergeVocabulary(
          staticVocabulary(base),
          observedVocabulary(target, [
            ...baseSingle.metrics,
            ...basePairs.flatMap((stats) => stats.metrics),
          ]),
        );
      }
    }
    const input: ClassifyInput = {
      ruleId: target,
      vocabulary,
      baselineVocabularies,
      ...(baseVocabulary === undefined ? {} : { baseVocabulary }),
      single: targetSingle,
      singles: singleStats,
      pairs: pairStats,
      thresholds: options.thresholds,
    };
    inputs.push(input);
    classifications.push(classifyRule(input));
    perTargetMs[target] = Math.round(
      [...usedDurations].reduce(
        (sum, key) => sum + (durations.get(key) ?? 0),
        0,
      ),
    );
  }
  return {
    classifications,
    inputs,
    timing: { elapsedMs: Math.round(now() - startedAt), perTargetMs },
  };
}

/** ルールのコンパイル後の JavaScript(語彙の文字列を拾う対象)を読む。 */
export async function withSources(
  bundles: readonly LoadedRuleBundle[],
): Promise<RuleWithSource[]> {
  return Promise.all(
    bundles.map(async (bundle) => ({
      module: bundle.module,
      source: await readFile(fileURLToPath(bundle.moduleUrl), 'utf8'),
    })),
  );
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * main(など)の版のルールを、git から読んで型を取り除き、読み込む。
 * 書き出し先は rules の dist の下(git の管理外)。
 */
export async function loadBaseRules(options: {
  rulesRoot: string;
  ref: string;
  ruleIds: readonly string[];
}): Promise<Map<string, BaseRule>> {
  const commit = git(options.rulesRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${options.ref}^{commit}`,
  ]).trim();
  const result = new Map<string, BaseRule>();
  for (const ruleId of options.ruleIds) {
    let typescript: string;
    try {
      typescript = git(options.rulesRoot, [
        'show',
        `${commit}:./${ruleId}/rule.ts`,
      ]);
    } catch {
      result.set(ruleId, null);
      continue;
    }
    try {
      const source = stripTypeScriptTypes(typescript);
      const directory = join(
        options.rulesRoot,
        'dist',
        '.classify-base',
        commit,
        ruleId,
      );
      await mkdir(directory, { recursive: true });
      const path = join(directory, 'rule.js');
      await writeFile(path, source);
      const loaded = (await import(pathToFileURL(path).href)) as {
        rule?: RuleModule;
      };
      if (
        !loaded.rule ||
        typeof loaded.rule.hooks !== 'object' ||
        loaded.rule.meta.ruleId !== ruleId
      ) {
        throw new Error('rule export is missing');
      }
      result.set(ruleId, { module: loaded.rule, source });
    } catch {
      result.set(ruleId, 'unavailable');
    }
  }
  return result;
}

export interface AllRulesSummary {
  rules: number;
  byCategory: Record<RuleCategory, number>;
  /** 区分の基準を変えたときの、区分ごとの本数(しきい値を決める材料)。 */
  alternatives: Record<string, Record<RuleCategory, number>>;
  pairs: {
    total: number;
    /** 2 本が関わった競合の解決が 1 件以上あった組み合わせの数。 */
    crossRuleConflict: number;
    /** conflict_events と同じ基準で 1 件以上あった組み合わせの数。 */
    serverDefinitionConflict: number;
    fireRateShift: number;
    gameLengthShift: number;
    invariantViolation: number;
    timedOut: number;
  };
}

function countCategories(
  classifications: readonly RuleClassification[],
): Record<RuleCategory, number> {
  return Object.fromEntries(
    RULE_CATEGORIES.map((category) => [
      category,
      classifications.filter((entry) => entry.category === category).length,
    ]),
  ) as Record<RuleCategory, number>;
}

export function summarizeAll(
  classifications: readonly RuleClassification[],
  alternatives: Record<string, readonly RuleClassification[]> = {},
): AllRulesSummary {
  const seen = new Map<string, Set<string>>();
  const mark = (kind: string, left: string, right: string) => {
    const set = seen.get(kind) ?? new Set<string>();
    set.add(pairKey(left, right));
    seen.set(kind, set);
  };
  for (const entry of classifications) {
    for (const pair of entry.pairs) {
      mark('total', entry.ruleId, pair.withRuleId);
      if (pair.timedOut) mark('timedOut', entry.ruleId, pair.withRuleId);
      if ((pair.conflicts?.crossRule ?? 0) > 0) {
        mark('crossRule', entry.ruleId, pair.withRuleId);
      }
      if ((pair.conflicts?.serverDefinition ?? 0) > 0) {
        mark('server', entry.ruleId, pair.withRuleId);
      }
      if ((pair.violations?.length ?? 0) > 0) {
        mark('violation', entry.ruleId, pair.withRuleId);
      }
    }
    for (const condition of entry.conditions) {
      if (!condition.withRuleId) continue;
      if (condition.kind === 'fire-rate-shift') {
        mark('fire', entry.ruleId, condition.withRuleId);
      }
      if (condition.kind === 'game-length-shift') {
        mark('length', entry.ruleId, condition.withRuleId);
      }
    }
  }
  const size = (kind: string) => seen.get(kind)?.size ?? 0;
  return {
    rules: classifications.length,
    byCategory: countCategories(classifications),
    alternatives: Object.fromEntries(
      Object.entries(alternatives).map(([name, entries]) => [
        name,
        countCategories(entries),
      ]),
    ),
    pairs: {
      total: size('total'),
      crossRuleConflict: size('crossRule'),
      serverDefinitionConflict: size('server'),
      fireRateShift: size('fire'),
      gameLengthShift: size('length'),
      invariantViolation: size('violation'),
      timedOut: size('timedOut'),
    },
  };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function numberArgument(name: string, fallback: number, integer: boolean) {
  const raw = argument(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    (integer && !Number.isSafeInteger(value))
  ) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

const USAGE =
  'usage: classify (--rule r0001-slug | --all) [--base-ref origin/main] [--games 20] [--games-per-set 3] [--seeds 1] [--time-budget-ms 540000] [--fire-rate-delta 0.3] [--turns-ratio 0.1] [--conflict-basis cross-rule|server-definition] [--rules-root packages/rules] [--out result.json]';

async function main(): Promise<void> {
  const ruleId = argument('--rule');
  const all = process.argv.includes('--all');
  if (Boolean(ruleId) === all) throw new Error(USAGE);
  const conflictBasis =
    argument('--conflict-basis') ?? DEFAULT_THRESHOLDS.conflictBasis;
  if (conflictBasis !== 'cross-rule' && conflictBasis !== 'server-definition') {
    throw new Error(USAGE);
  }
  const thresholds: ClassificationThresholds = {
    fireRateDelta: numberArgument(
      '--fire-rate-delta',
      DEFAULT_THRESHOLDS.fireRateDelta,
      false,
    ),
    turnsRatio: numberArgument(
      '--turns-ratio',
      DEFAULT_THRESHOLDS.turnsRatio,
      false,
    ),
    conflictBasis,
  };
  const games = numberArgument('--games', DEFAULT_GAMES, true);
  const gamesPerSet = numberArgument(
    '--games-per-set',
    DEFAULT_GAMES_PER_SET,
    true,
  );
  const seeds = numberArgument('--seeds', DEFAULT_SEEDS, true);
  const timeBudgetMs = all
    ? Number.POSITIVE_INFINITY
    : numberArgument('--time-budget-ms', DEFAULT_TIME_BUDGET_MS, true);
  const rulesRoot = resolve(argument('--rules-root') ?? defaultRulesRoot());
  const baseRef = argument('--base-ref');
  const rules = await withSources(
    await loadRuleBundles({
      rulesRoot,
      ...(ruleId === undefined ? {} : { newRuleId: ruleId }),
    }),
  );
  const targets = all
    ? rules.map((rule) => rule.module.meta.ruleId)
    : [ruleId!];
  const baseRules =
    baseRef === undefined
      ? undefined
      : await loadBaseRules({ rulesRoot, ref: baseRef, ruleIds: targets });
  const run = classifyRules({
    rules,
    targets,
    games,
    gamesPerSet,
    seeds,
    thresholds,
    timeBudgetMs,
    ...(baseRules === undefined ? {} : { baseRules }),
  });
  const settings = {
    games,
    gamesPerSet,
    seeds,
    seedPrefix: 'classify',
    thresholds,
    ...(all ? {} : { timeBudgetMs }),
    ...(baseRef === undefined ? {} : { baseRef }),
  };
  const output = all
    ? {
        schemaVersion: 1,
        settings,
        summary: summarizeAll(run.classifications, {
          // 競合の基準を conflict_events と同じにした場合。
          'conflict-basis=server-definition': run.inputs.map((input) =>
            classifyRule({
              ...input,
              thresholds: { ...thresholds, conflictBasis: 'server-definition' },
            }),
          ),
          // 発動の割合とゲームの長さを見ず、競合の解決だけで判定した場合。
          'conflict-resolution-only': run.inputs.map((input) =>
            classifyRule({
              ...input,
              thresholds: {
                ...thresholds,
                fireRateDelta: Number.POSITIVE_INFINITY,
                turnsRatio: Number.POSITIVE_INFINITY,
              },
            }),
          ),
        }),
        rules: run.classifications,
        timing: run.timing,
      }
    : {
        schemaVersion: 1,
        settings,
        ...run.classifications[0]!,
        timing: {
          elapsedMs: run.timing.elapsedMs,
          timedOut: run.classifications[0]!.pairs.some((pair) => pair.timedOut),
        },
      };
  const serialized = `${JSON.stringify(output, null, 2)}\n`;
  const out = argument('--out');
  if (out) {
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), serialized);
  }
  process.stdout.write(serialized);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
