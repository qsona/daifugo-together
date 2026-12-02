import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { FactoryError } from './factory-errors.js';
import type { ProcessPort, ProcessResult } from './process.js';

/**
 * 実装の工程の作業ディレクトリ (PRD §5.2)。
 *
 * ジョブごとの根 (`<IMPLEMENT_WORK_ROOT>/daifugo-factory-implement-<ジョブ>-a<試行>/`) の下に:
 * - `base/`: main の clone と install。この中では何も実行しない。複製の元。
 * - `codex/`: base の複製。Codex が書く (Codex の sandbox の中)。Codex が動いたあとは、
 *   ファイルを読む対象としてだけ扱う。ここのプログラムを sandbox の外で実行しない。
 * - `verify-<round>/`: base の複製に、2 ファイルを写したもの。検収のコマンドは
 *   sandbox の中でだけ実行する。round ごとに作り直す (前の round のテストのコードが
 *   書き換えたものを、次の検収に持ち込まないため)。
 * - `publish/`: Codex も検収も触れていない clone (install しない)。スクリプトが
 *   2 ファイルを写し、git と gh を実行する。
 * - `accepted/`: 検収を通った 2 ファイルの内容 (スクリプトが書く)。
 * - `VIOLATIONS` の写しなどの小さなファイル。
 */

export const RULE_FILE_LIMITS = {
  'rule.ts': 64 * 1024,
  'rule.test.ts': 128 * 1024,
} as const;
export type RuleFileName = keyof typeof RULE_FILE_LIMITS;
export const RULE_FILES = Object.keys(RULE_FILE_LIMITS) as RuleFileName[];

const RULE_ID = /^r\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export function ruleDirectoryOf(ruleId: string): string {
  if (!RULE_ID.test(ruleId) || ruleId.length > 90) {
    throw new FactoryError('rule-id');
  }
  return `packages/rules/${ruleId}`;
}

export function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function failed(result: { timedOut: boolean; exitCode: number | null }) {
  return result.timedOut || result.exitCode !== 0;
}

/** main の浅い clone (再試行しない。時間の上限は呼ぶ側の残り時間)。 */
export async function cloneMain(options: {
  process: ProcessPort;
  repositoryUrl: string;
  destination: string;
  cwd: string;
  timeoutMs: number;
}): Promise<void> {
  let result: Awaited<ReturnType<ProcessPort['run']>>;
  try {
    result = await options.process.run({
      command: 'git',
      args: [
        'clone',
        '--quiet',
        '--depth=1',
        '--branch',
        'main',
        '--',
        options.repositoryUrl,
        options.destination,
      ],
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
    });
  } catch {
    throw new FactoryError('git-clone');
  }
  if (failed(result)) throw new FactoryError('git-clone');
}

/**
 * 依存の install (main の lockfile。既存の implement:prepare と同じく sandbox の外)。
 * store からの取り込みは、hard link にしない (Codex が node_modules のファイルを
 * 書き換えて、store の中身を変えないように)。
 */
export async function installDependencies(options: {
  process: ProcessPort;
  directory: string;
  timeoutMs: number;
}): Promise<void> {
  let result: Awaited<ReturnType<ProcessPort['run']>>;
  try {
    result = await options.process.run({
      command: 'pnpm',
      args: [
        'install',
        '--frozen-lockfile',
        '--config.package-import-method=clone-or-copy',
      ],
      cwd: options.directory,
      timeoutMs: options.timeoutMs,
    });
  } catch {
    throw new FactoryError('pnpm-install');
  }
  if (failed(result)) throw new FactoryError('pnpm-install');
}

/**
 * ディレクトリの複製。macOS では APFS の複製 (`cp -c`)、ほかでは Node の複製。
 * シンボリックリンクは、リンクのまま写す。
 */
export async function copyTree(
  source: string,
  destination: string,
  processPort?: ProcessPort,
): Promise<void> {
  if (process.platform === 'darwin' && processPort) {
    let result: Awaited<ReturnType<ProcessPort['run']>>;
    try {
      result = await processPort.run({
        command: '/bin/cp',
        args: ['-c', '-R', source, destination],
        cwd: '/',
        timeoutMs: 5 * 60_000,
      });
    } catch {
      throw new FactoryError('workspace-copy');
    }
    if (failed(result)) throw new FactoryError('workspace-copy');
    return;
  }
  try {
    await cp(source, destination, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
  } catch {
    throw new FactoryError('workspace-copy');
  }
}

/** Codex に読ませる必要のない指示のファイル (PRD §5.2)。Codex を動かす前に取り除く。 */
export const INSTRUCTION_PATHS = [
  'AGENTS.md',
  'CLAUDE.md',
  '.agents',
  '.claude',
  '.codex',
] as const;

export async function removeInstructionFiles(root: string): Promise<void> {
  for (const path of INSTRUCTION_PATHS) {
    await rm(join(root, path), { recursive: true, force: true });
  }
}

/**
 * codex/ から 1 つのファイルを、内容として読む。根からの各階層がシンボリック
 * リンクでない通常のディレクトリで、ファイルが通常のファイル (リンクでない) で、
 * link の数が 1 で、大きさが上限以内であることを、開いた fd で確かめる。
 * 読むときもリンクを辿らない (O_NOFOLLOW)。
 */
export async function readGeneratedFile(
  root: string,
  ruleDirectory: string,
  name: RuleFileName,
): Promise<
  | { status: 'ok'; content: Buffer }
  | { status: 'missing' }
  | {
      status: 'invalid';
      reason: string;
    }
> {
  const parts = ruleDirectory.split('/');
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let stats;
    try {
      stats = await lstat(current);
    } catch {
      return { status: 'missing' };
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return { status: 'invalid', reason: `${ruleDirectory}: not a directory` };
    }
  }
  const path = join(current, name);
  const limit = RULE_FILE_LIMITS[name];
  // リンクを辿らず (O_NOFOLLOW)、FIFO などで止まらず (O_NONBLOCK) に開き、開いた fd の
  // fstat で確かめてから読む (確かめと読み出しのあいだに差し替えられないように)。
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'invalid', reason: `${name}: not a regular file` };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1) {
      return { status: 'invalid', reason: `${name}: not a regular file` };
    }
    if (opened.size > limit) {
      return {
        status: 'invalid',
        reason: `${name}: exceeds ${String(limit)} bytes`,
      };
    }
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { status: 'ok', content: buffer.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}

/** codex/ のルールのディレクトリにある、決まった 4 つ以外の項目 (読むだけ)。 */
export async function unexpectedRuleEntries(
  root: string,
  ruleDirectory: string,
): Promise<string[]> {
  const expected = new Set([
    'meta.json',
    'SPEC.json',
    'rule.ts',
    'rule.test.ts',
  ]);
  try {
    const entries = await readdir(join(root, ruleDirectory), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !expected.has(entry.name) || entry.isSymbolicLink())
      .map((entry) => entry.name.replace(/[^\w.-]/gu, '?').slice(0, 80));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 秘密の検査 (受け入れ条件 6)

/** 秘密の形の文字列 (種類の名前だけを返す)。 */
const SECRET_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
  [
    'github-token',
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  ],
  ['openai-key', /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/u],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/u],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/u],
  ['aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u],
  ['google-key', /\bAIza[0-9A-Za-z_-]{35}\b/u],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/u],
  [
    'jwt',
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u,
  ],
];

/** 秘密を持つとみなす環境変数の名前 (PAT は語として。PATH は含めない)。 */
const SECRET_NAME =
  /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|(?:^|_)PAT(?:$|_)/iu;
/** 短すぎる値は、誤検出を避けるために見ない。 */
const MIN_SECRET_LENGTH = 8;

/** URL に含まれる資格情報 (ユーザー名とパスワード)。 */
function urlCredentials(value: string): string[] {
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return [];
  try {
    const url = new URL(value);
    return [url.username, url.password]
      .map((part) => decodeURIComponent(part))
      .filter((part) => part.length >= MIN_SECRET_LENGTH);
  } catch {
    return [];
  }
}

/** このプロセスが持つ秘密の値 (環境変数で受け取ったもの)。8 文字未満は見ない。 */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (SECRET_NAME.test(name) && value.length >= MIN_SECRET_LENGTH) {
      values.add(value);
    }
    for (const credential of urlCredentials(value)) values.add(credential);
  }
  return [...values];
}

/** 見つかった秘密の種類 (値は返さない)。空なら見つからなかった。 */
export function findSecrets(
  content: string,
  values: readonly string[],
): string[] {
  const found = new Set<string>();
  for (const value of values) {
    if (content.includes(value)) found.add('environment-value');
  }
  for (const [kind, pattern] of SECRET_PATTERNS) {
    if (pattern.test(content)) found.add(kind);
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// sandbox の外の子プロセス (git・gh・pnpm・cp)

/**
 * SpawnProcessPort と同じく実行するが、子プロセスを自分のプロセスグループで起動し、
 * 時間切れと killAll() で、孫プロセスごと止める (番人と SIGTERM で止めるため)。
 */
export class TrackedProcessPort implements ProcessPort {
  readonly #children = new Set<ReturnType<typeof spawn>>();

  killAll(): void {
    for (const child of this.#children) killGroup(child);
  }

  run(input: {
    command: string;
    args: string[];
    cwd: string;
    stdin?: string;
    timeoutMs: number;
  }): Promise<ProcessResult> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      this.#children.add(child);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const cap = (current: string, chunk: Buffer) =>
        current.length >= 64 * 1024
          ? current
          : `${current}${chunk.toString('utf8')}`.slice(0, 64 * 1024);
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child);
      }, input.timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = cap(stdout, chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = cap(stderr, chunk);
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        this.#children.delete(child);
        reject(error);
      });
      child.once('close', (exitCode) => {
        clearTimeout(timer);
        this.#children.delete(child);
        resolvePromise({ exitCode, stdout, stderr, timedOut });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(input.stdin);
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
