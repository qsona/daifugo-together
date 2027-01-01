import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { FactoryError } from './factory-errors.js';

/**
 * 検収の sandbox (PRD §5.6)。ルールのコードとテストのコードを実行する項目を、
 * macOS の `sandbox-exec` の中で実行する。モデルは使わない。
 *
 * - 通信はすべて断る。
 * - 書き込みは、検収用のディレクトリ (verify/) の中の、検収が書く必要のある場所だけ
 *   (VERIFY_WRITABLE と vite の一時・cache の場所)。node_modules の道具、設定のファイル、
 *   packages/ の下のソースには書けない。そのうえで、検収の対象の
 *   2 ファイルと、その親のディレクトリ (verify/ まで) への書き込みを断る (書き換え、
 *   rename での差し替え、親のディレクトリの付け替えを防ぐ。M-3)。
 * - 読み取りは、禁止の一覧の方式: ホーム・主のチェックアウト・確認の窓口・$TMPDIR・
 *   /private/tmp・/Volumes・作業ディレクトリの根 (draft/・publish/・状態ファイル) の
 *   中身を断り、そのうえで node の置き場所と verify/ を許す。一覧にない場所
 *   (/etc、/Users/Shared、/Library、/opt/homebrew など) は読める。
 *   ディレクトリの属性 (stat) は、node が実パスを解くために許す。
 * - signal は、同じ sandbox の中のプロセス (自分と自分の子) にだけ送れる (M-4)。
 * - pnpm は使わない (sandbox の中で `pnpm exec` が install を始めたため。§8)。
 *   node で、verify/ の node_modules の中の入口を直接実行する。
 * - 子プロセスの環境変数は、PATH・HOME(verify/ の中)・TMPDIR(verify/ の中)・LANG・CI だけ。
 * - 実行できるのは node の実体だけ。mach のサービスの参照も断る。
 */

export interface SandboxPolicy {
  /** 書き込みと読み取りを許すディレクトリ (検収用の verify/)。 */
  workspace: string;
  /** 読み取りを許すディレクトリ (node の置き場所など)。 */
  readable: readonly string[];
  /** 中身の読み取りを断るディレクトリ (ホーム、主のチェックアウトなど)。 */
  unreadable: readonly string[];
  /** 書き込みを断るファイル (検収の対象の 2 ファイル。workspace の中)。 */
  protectedFiles?: readonly string[];
  /**
   * 書き込みを許す場所 (workspace の中の相対パス)。指定すれば、workspace の全体では
   * なく、ここと vite の一時・cache の場所 (どの深さの `node_modules/.vite`・
   * `node_modules/.vite-temp` も) だけに書ける。省略すれば workspace の全体。
   */
  writable?: readonly string[];
}

/** 検収が書く必要のある場所 (2026-12-02 の実測で、6 項目がこれだけで通った)。 */
export const VERIFY_WRITABLE = [
  '.sandbox-home',
  '.sandbox-tmp',
  'packages/core/dist',
  'packages/rules/generated',
] as const;

/** Seatbelt の正規表現の中で、パスを文字どおりに比べるための逃がし。 */
function regexLiteral(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function writeRules(policy: SandboxPolicy): string {
  const workspace = quote(policy.workspace);
  if (policy.writable === undefined) return `(subpath ${workspace})`;
  const root = resolve(policy.workspace);
  return [
    ...policy.writable.map((path) => {
      const absolute = resolve(root, path);
      if (!absolute.startsWith(`${root}/`)) {
        throw new FactoryError('sandbox-path');
      }
      return `(subpath ${quote(absolute)})`;
    }),
    `(regex #"^${regexLiteral(root)}/(.*/)?node_modules/\\.vite(-temp)?(/|$)")`,
  ].join(' ');
}

/** 守るファイルと、その親のディレクトリ (workspace まで)。 */
function protectedPaths(policy: SandboxPolicy): string[] {
  const workspace = resolve(policy.workspace);
  const paths = new Set<string>();
  for (const file of policy.protectedFiles ?? []) {
    let current = resolve(file);
    if (!current.startsWith(`${workspace}/`)) {
      throw new FactoryError('sandbox-path');
    }
    paths.add(current);
    while (current !== workspace) {
      current = dirname(current);
      paths.add(current);
    }
  }
  return [...paths].sort();
}

function quote(path: string): string {
  if (!path.startsWith('/') || /["\\\n\r\0]/u.test(path)) {
    throw new FactoryError('sandbox-path');
  }
  // 末尾の `/` と `.`・`..` を落とした形にする (subpath は実パスで比べられる)。
  return `"${resolve(path)}"`;
}

/**
 * Seatbelt の profile。同じ操作には後に書いた規則が効き、より細かい操作
 * (file-read-data) を断る規則は、大きい操作 (file-read*) の許可では外れない
 * (2026-12-02 にこの Mac で確かめた)。そのため、許すときも同じ細かさで書く。
 */
export function sandboxProfile(
  policy: SandboxPolicy,
  executable: string,
): string {
  const workspace = quote(policy.workspace);
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write* ${writeRules(policy)} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    ...policy.unreadable.map(
      (path) =>
        `(deny file-read-data file-read-xattr (subpath ${quote(path)}))`,
    ),
    `(allow file-read-data file-read-xattr ${[
      ...policy.readable.map((path) => `(subpath ${quote(path)})`),
      `(subpath ${workspace})`,
    ].join(' ')})`,
    // 実行できるのは node の実体だけ (テストのコードが sh や open を起動して、
    // sandbox の外のプロセスに頼むことを防ぐ)。mach のサービスも断る。
    // 2026-12-02 の実測で、検収の 6 つの項目はこの形で通った。
    '(deny process-exec)',
    `(allow process-exec (literal ${quote(executable)}))`,
    '(deny mach-lookup)',
    // signal は、同じ sandbox の中のプロセスにだけ (外のプロセスを止めさせない)。
    '(deny signal)',
    '(allow signal (target same-sandbox))',
  ];
  const guarded = protectedPaths(policy);
  if (guarded.length > 0) {
    lines.push(
      `(deny file-write* ${guarded.map((path) => `(literal ${quote(path)})`).join(' ')})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export interface SandboxRunResult {
  exitCode: number | null;
  /** 標準出力と標準エラー (検収の違反の説明にだけ使う。データ)。 */
  output: string;
  timedOut: boolean;
}

export interface SandboxRunner {
  /** node で、verify/ の中の入口を実行する (`node <args...>`)。cwd は verify/ の中。 */
  run(input: {
    policy: SandboxPolicy;
    cwd: string;
    args: string[];
    timeoutMs: number;
  }): Promise<SandboxRunResult>;
}

const MAX_OUTPUT = 64 * 1024;

/** node の置き場所 (実パスの、bin の 1 つ上)。 */
export function nodeInstallRoot(execPath = process.execPath): string {
  return dirname(dirname(realpathSync(execPath)));
}

export class SandboxExecRunner implements SandboxRunner {
  readonly #node: string;
  readonly #sandboxExec: string;
  readonly #children = new Set<ReturnType<typeof spawn>>();

  constructor(options: { node?: string; sandboxExec?: string } = {}) {
    this.#node = options.node ?? realpathSync(process.execPath);
    this.#sandboxExec = options.sandboxExec ?? '/usr/bin/sandbox-exec';
  }

  killAll(): void {
    for (const child of this.#children) killGroup(child);
  }

  async run(input: {
    policy: SandboxPolicy;
    cwd: string;
    args: string[];
    timeoutMs: number;
  }): Promise<SandboxRunResult> {
    if (process.platform !== 'darwin') {
      throw new FactoryError('sandbox-unavailable');
    }
    const home = join(input.policy.workspace, '.sandbox-home');
    const tmp = join(input.policy.workspace, '.sandbox-tmp');
    await mkdir(home, { recursive: true });
    await mkdir(tmp, { recursive: true });
    const profile = sandboxProfile(input.policy, this.#node);
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.#sandboxExec,
        ['-p', profile, this.#node, ...input.args],
        {
          cwd: input.cwd,
          env: {
            PATH: '/usr/bin:/bin',
            HOME: home,
            TMPDIR: tmp,
            LANG: 'en_US.UTF-8',
            CI: '1',
            NO_COLOR: '1',
            FORCE_COLOR: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        },
      );
      this.#children.add(child);
      let output = '';
      let timedOut = false;
      const collect = (chunk: Buffer) => {
        if (output.length < MAX_OUTPUT) output += chunk.toString('utf8');
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child);
      }, input.timeoutMs);
      child.once('error', () => {
        clearTimeout(timer);
        this.#children.delete(child);
        reject(new FactoryError('sandbox-spawn'));
      });
      child.once('close', (exitCode) => {
        clearTimeout(timer);
        this.#children.delete(child);
        killGroup(child);
        resolve({ exitCode, output: output.slice(0, MAX_OUTPUT), timedOut });
      });
    });
  }
}

function killGroup(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // すでに終わっている。
  }
}

/** 検収の違反の説明 (データ)。出力は長さを切る。 */
function failure(label: string, result: SandboxRunResult): string {
  const detail =
    result.output.trim() ||
    (result.timedOut
      ? 'command timed out'
      : `command exited with ${String(result.exitCode)}`);
  return `${label}: ${detail.slice(0, 4_000)}`;
}

/** 検収が時間の上限に達した。違反にするか、やり直すかは、呼ぶ側が決める。 */
export class VerifyTimeoutError extends FactoryError {
  constructor(readonly violation: string) {
    super('verify-timeout');
  }
}

/**
 * 2 ファイルを prettier で整形する (検収の前に 1 回)。書けるのは、ルールの
 * ディレクトリと、sandbox の HOME・TMPDIR だけ。構文の誤りは、違反として返す。
 */
export async function formatInSandbox(options: {
  runner: SandboxRunner;
  policy: Omit<SandboxPolicy, 'writable' | 'protectedFiles'>;
  root: string;
  ruleDirectory: string;
  timeoutMs: number;
}): Promise<string[]> {
  const result = await options.runner.run({
    policy: {
      ...options.policy,
      writable: ['.sandbox-home', '.sandbox-tmp', options.ruleDirectory],
    },
    cwd: options.root,
    args: [
      'node_modules/prettier/bin/prettier.cjs',
      '--write',
      `${options.ruleDirectory}/rule.ts`,
      `${options.ruleDirectory}/rule.test.ts`,
    ],
    timeoutMs: options.timeoutMs,
  });
  if (result.timedOut) throw new VerifyTimeoutError(failure('format', result));
  return result.exitCode === 0 ? [] : [failure('format', result)];
}

/**
 * 既存の検収 (LocalImplementationVerifier) と同じ項目を、sandbox の中で実行する。
 * prettier の検査 → core の build → rules の registry の生成と typecheck → 対象のテスト。
 */
export async function verifyInSandbox(options: {
  runner: SandboxRunner;
  policy: SandboxPolicy;
  /** verify/ (リポジトリの根)。 */
  root: string;
  /** リポジトリの根からの、ルールのディレクトリ (packages/rules/<id>)。 */
  ruleDirectory: string;
  timeoutMs: number;
  now?: () => number;
  /**
   * 各 step のあとに呼ぶ検査 (検収の対象の 2 ファイルが、検収の前に読んだ内容と
   * 同じか)。違えば違反の文を返す。
   */
  afterStep?: () => Promise<string[]>;
}): Promise<string[]> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  const rule = `${options.ruleDirectory}/rule.ts`;
  const test = `${options.ruleDirectory}/rule.test.ts`;
  const steps: Array<{ label: string; cwd: string; args: string[] }> = [
    {
      label: 'format',
      cwd: options.root,
      args: ['node_modules/prettier/bin/prettier.cjs', '--check', rule, test],
    },
    {
      label: 'core build',
      cwd: join(options.root, 'packages/core'),
      args: [
        '../../node_modules/typescript/bin/tsc',
        '-p',
        'tsconfig.build.json',
      ],
    },
    {
      label: 'typecheck',
      cwd: join(options.root, 'packages/rules'),
      args: ['scripts/generate-registry.mjs'],
    },
    {
      label: 'typecheck',
      cwd: join(options.root, 'packages/rules'),
      args: [
        '../../node_modules/typescript/bin/tsc',
        '--noEmit',
        '-p',
        'tsconfig.json',
      ],
    },
    {
      // rule.meta と meta.json の一致 (CI と同じ registry の検査)。
      label: 'meta',
      cwd: options.root,
      args: [
        'node_modules/vitest/vitest.mjs',
        'run',
        'packages/rules/src/registry-generator.test.ts',
        '-t',
        'meta.json',
      ],
    },
    {
      label: 'rule.test.ts',
      cwd: options.root,
      args: ['node_modules/vitest/vitest.mjs', 'run', test],
    },
  ];
  for (const step of steps) {
    const left = deadline - now();
    if (left <= 0) {
      throw new VerifyTimeoutError(`${step.label}: verification timed out`);
    }
    const result = await options.runner.run({
      policy: options.policy,
      cwd: step.cwd,
      args: step.args,
      timeoutMs: left,
    });
    const changed = (await options.afterStep?.()) ?? [];
    if (changed.length > 0) return changed;
    if (result.timedOut) {
      throw new VerifyTimeoutError(failure(step.label, result));
    }
    if (result.exitCode !== 0) return [failure(step.label, result)];
    // meta の検査が、テストを 1 件以上実行したこと (-t の名前が変わって 0 件で
    // 通ることを防ぐ)。出力は sandbox の中のコードが書けるので、補助の検査。
    if (step.label === 'meta' && !ranAtLeastOne(result.output)) {
      return ['meta: no test ran (registry-generator.test.ts -t meta.json)'];
    }
  }
  return [];
}

export function ranAtLeastOne(output: string): boolean {
  // 色の制御の列 (ESC [ ... m) を落とす。
  const escape = String.fromCharCode(27);
  const plain = output
    .split(escape)
    .map((part, index) =>
      index === 0 ? part : part.replace(/^\[[0-9;]*m/u, ''),
    )
    .join('');
  const match = /Tests\s+(\d+) passed/u.exec(plain);
  return match !== null && Number(match[1]) >= 1;
}
