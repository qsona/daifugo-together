import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FactoryError } from './factory-errors.js';

/**
 * ルールの区分 (`rules:classify`) を、PR の先頭コミットで実行する。
 *
 * 区分の判定は PR のルールのコードを実行するので、次の形でだけ動かす。
 * - 開発者のチェックアウトではなく、実行ごとに作る一時ディレクトリの clone で。
 * - 子プロセスの環境変数は、動かすのに要るもの (PATH、HOME など) だけ。管理 API の
 *   トークンなどの秘密は渡さない。
 * - 呼ぶ側は、PR の検査 (差分ガードを含む) がすべて通った PR にだけ使う。
 * - 時間の上限を超えたら、プロセスグループごと止める。
 *
 * 子プロセスの出力は読み捨て、結果のファイル (JSON) だけを検査して読む。
 */

export const RULE_CATEGORIES = [
  'semantic-change',
  'new-vocabulary',
  'conflict',
  'routine',
] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<RuleCategory, string> = {
  'semantic-change': '意味の変更',
  'new-vocabulary': '新しい語彙',
  conflict: '競合',
  routine: '定型',
};

const CONDITION_KINDS = [
  'base-unavailable',
  'vocabulary-changed',
  'new-vocabulary',
  'conflict-resolution',
  'fire-rate-shift',
  'game-length-shift',
  'invariant-violation',
  'rule-disabled',
  'timed-out',
] as const;

const VOCABULARY_KEYS = [
  'hooks',
  'effects',
  'inputKinds',
  'miniGames',
  'engineFeatures',
] as const;

export interface ClassificationCondition {
  category: RuleCategory;
  kind: (typeof CONDITION_KINDS)[number];
  withRuleId: string | null;
  /** スクリプトが書いた根拠の文 (ルールの id を含む。引用にしてだけ使う)。 */
  detail: string;
}

export interface ClassificationSummary {
  category: RuleCategory;
  existing: boolean | null;
  conditions: ClassificationCondition[];
  vocabulary: Record<(typeof VOCABULARY_KEYS)[number], string[]>;
  single: {
    completedGames: number;
    avgTurnsPerGame: number;
    fireRate: number;
    violations: number;
    disabledRules: number;
  } | null;
  pairs: number;
  timedOut: boolean;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const VOCABULARY_WORD = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const RULE_ID = /^r\d{4}-[a-z0-9-]{1,80}$/u;

/** `rules:classify --rule` の出力 (schemaVersion 1) を検査して、要る値だけを取る。 */
export function parseClassification(
  value: unknown,
  ruleId: string,
): ClassificationSummary {
  const root = object(value);
  if (
    !root ||
    root.schemaVersion !== 1 ||
    root.ruleId !== ruleId ||
    !(RULE_CATEGORIES as readonly unknown[]).includes(root.category) ||
    !Array.isArray(root.conditions)
  ) {
    throw new FactoryError('classify-output');
  }
  const conditions = root.conditions.map((entry) => {
    const condition = object(entry);
    if (
      !condition ||
      !(RULE_CATEGORIES as readonly unknown[]).includes(condition.category) ||
      !(CONDITION_KINDS as readonly unknown[]).includes(condition.kind)
    ) {
      throw new FactoryError('classify-output');
    }
    return {
      category: condition.category as RuleCategory,
      kind: condition.kind as ClassificationCondition['kind'],
      withRuleId:
        typeof condition.withRuleId === 'string' &&
        RULE_ID.test(condition.withRuleId)
          ? condition.withRuleId
          : null,
      detail:
        typeof condition.detail === 'string'
          ? condition.detail.slice(0, 500)
          : '',
    };
  });
  const vocabularyRoot = object(root.vocabulary);
  const vocabulary = Object.fromEntries(
    VOCABULARY_KEYS.map((key) => [
      key,
      Object.keys(object(vocabularyRoot?.[key]) ?? {})
        .filter((word) => VOCABULARY_WORD.test(word))
        .sort(),
    ]),
  ) as ClassificationSummary['vocabulary'];
  const single = object(root.single);
  const number = (field: unknown) =>
    typeof field === 'number' && Number.isFinite(field) ? field : NaN;
  const singleSummary =
    single &&
    [single.completedGames, single.avgTurnsPerGame, single.fireRate].every(
      (field) => !Number.isNaN(number(field)),
    )
      ? {
          completedGames: number(single.completedGames),
          avgTurnsPerGame: number(single.avgTurnsPerGame),
          fireRate: number(single.fireRate),
          violations: Array.isArray(single.violations)
            ? single.violations.length
            : 0,
          disabledRules: Array.isArray(single.disabledRuleIds)
            ? single.disabledRuleIds.length
            : 0,
        }
      : null;
  return {
    category: root.category as RuleCategory,
    existing: typeof root.existing === 'boolean' ? root.existing : null,
    conditions,
    vocabulary,
    single: singleSummary,
    pairs: Array.isArray(root.pairs) ? root.pairs.length : 0,
    timedOut: object(root.timing)?.timedOut === true,
  };
}

export interface RuleClassifier {
  /** 失敗は FactoryError (種類だけ)。 */
  classify(input: {
    ruleId: string;
    headSha: string;
    timeoutMs: number;
  }): Promise<ClassificationSummary>;
}

/** 子プロセスを 1 つ動かす (テストで差し替える)。 */
export type GroupRunner = (input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}) => Promise<'ok' | 'failed' | 'timeout'>;

/** プロセスグループで起動し、時間を超えたらグループごと止める。出力は捨てる。 */
export const runInGroup: GroupRunner = (input) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      });
    } catch {
      resolve('failed');
      return;
    }
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // すでに終わっている。
      }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, input.timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve('failed');
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      kill();
      resolve(timedOut ? 'timeout' : code === 0 ? 'ok' : 'failed');
    });
  });

/** 子プロセスに渡す環境変数 (秘密を含まない)。 */
export const CLASSIFY_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
] as const;

export function classifyEnvironment(
  source: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CLASSIFY_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  // 認証の入力を待たない。
  env.GIT_TERMINAL_PROMPT = '0';
  env.CI = '1';
  return env;
}

const SHA = /^[0-9a-f]{40}$/u;

export class WorkspaceRuleClassifier implements RuleClassifier {
  readonly #repositoryUrl: string;
  readonly #env: Record<string, string>;
  readonly #tmpRoot: string;
  readonly #run: GroupRunner;
  readonly #now: () => number;

  constructor(options: {
    repositoryUrl: string;
    env: NodeJS.ProcessEnv;
    tmpRoot?: string;
    run?: GroupRunner;
    now?: () => number;
  }) {
    this.#repositoryUrl = options.repositoryUrl;
    this.#env = classifyEnvironment(options.env);
    this.#tmpRoot = options.tmpRoot ?? tmpdir();
    this.#run = options.run ?? runInGroup;
    this.#now = options.now ?? Date.now;
  }

  async classify(input: {
    ruleId: string;
    headSha: string;
    timeoutMs: number;
  }): Promise<ClassificationSummary> {
    if (!RULE_ID.test(input.ruleId) || !SHA.test(input.headSha)) {
      throw new FactoryError('classify-input');
    }
    if (
      !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/u.test(this.#repositoryUrl)
    ) {
      throw new FactoryError('config-repository-url');
    }
    const deadline = this.#now() + input.timeoutMs;
    const work = await mkdtemp(
      join(this.#tmpRoot, 'daifugo-factory-classify-'),
    );
    try {
      const repo = join(work, 'repo');
      const out = join(work, 'classification.json');
      const step = async (
        kind: string,
        command: string,
        args: string[],
        cwd: string,
      ) => {
        const remaining = deadline - this.#now();
        if (remaining <= 0) throw new FactoryError('classify-timeout');
        const result = await this.#run({
          command,
          args,
          cwd,
          env: this.#env,
          timeoutMs: remaining,
        });
        if (result === 'timeout') throw new FactoryError('classify-timeout');
        if (result !== 'ok') throw new FactoryError(kind);
      };
      await step(
        'classify-clone',
        'git',
        [
          'clone',
          '--quiet',
          '--no-tags',
          '--single-branch',
          '--branch',
          'main',
          this.#repositoryUrl,
          repo,
        ],
        work,
      );
      await step(
        'classify-clone',
        'git',
        ['fetch', '--quiet', '--no-tags', 'origin', input.headSha],
        repo,
      );
      await step(
        'classify-clone',
        'git',
        ['checkout', '--quiet', '--detach', input.headSha],
        repo,
      );
      await step(
        'classify-install',
        'pnpm',
        ['install', '--frozen-lockfile', '--prefer-offline'],
        repo,
      );
      // 区分の判定の時間の上限は、残り時間から、終わりの処理のぶんを引いたもの。
      const budget = Math.max(1, deadline - this.#now() - 15_000);
      await step(
        'classify-run',
        'pnpm',
        [
          '--filter',
          '@daifugo/sim',
          'classify',
          '--',
          '--rule',
          input.ruleId,
          '--base-ref',
          'origin/main',
          '--time-budget-ms',
          String(budget),
          '--out',
          out,
        ],
        repo,
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(out, 'utf8')) as unknown;
      } catch {
        throw new FactoryError('classify-output');
      }
      return parseClassification(parsed, input.ruleId);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
