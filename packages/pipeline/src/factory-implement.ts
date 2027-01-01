import { mkdirSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { PipelineJob, QueuedImplementation } from '@daifugo/server';

import {
  buildImplementPrompt,
  ClaudeImplementer,
  implementCaller,
  MALFORMED_PREFIX,
  readReferences,
  type ImplementResult,
  type RuleFiles,
  type RuleImplementer,
} from './claude-implement.js';
import { errorKind, FactoryError } from './factory-errors.js';
import {
  MAX_ROUNDS,
  MAX_RUNS,
  orphanReference,
  renderOrphanNotice,
  renderRunFailureNotice,
  renderStuckRequest,
  runFailureReference,
  stuckKind,
  stuckOptions,
  stuckReference,
  stuckReferenceFrom,
  STUCK_KIND,
  RETRY_CHOICE,
  FAIL_CHOICE,
  type StuckEvent,
} from './factory-implement-request.js';
import {
  jobRoot,
  loadState,
  newJobState,
  saveState,
  statePath,
  type JobState,
  type StationState,
} from './factory-implement-state.js';
import {
  cloneMain,
  copyTree,
  findSecrets,
  installDependencies,
  readGeneratedFile,
  RULE_FILE_LIMITS,
  RULE_FILES,
  ruleDirectoryOf,
  secretValues,
  sha256,
  TrackedProcessPort,
  type RuleFileName,
} from './factory-implement-workspace.js';
import {
  adminClientFromEnv,
  adminSettingsFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  repositoryRoot,
  type FactoryAdminClient,
  type FetchLike,
  type InboxRequest,
} from './factory-io.js';
import { acquireLock, throttleUnconfirmed } from './factory-judge.js';
import { ruleNumber } from './factory-packet.js';
import { repositoryUrlFrom } from './factory-packets.js';
import {
  formatInSandbox,
  nodeInstallRoot,
  VerifyTimeoutError,
  SandboxExecRunner,
  VERIFY_WRITABLE,
  verifyInSandbox,
  type SandboxPolicy,
  type SandboxRunner,
} from './factory-sandbox.js';
import { GitImplementationPublisher } from './git-publisher.js';
import { HttpPipelineJobPort } from './implementation-api.js';
import { verifyGitHubPublisher } from './implementation-cli-workflow.js';
import {
  FACTORY_IMPLEMENTATION_PROMPT_VERSION,
  prepareImplementation,
  type PipelineJobPort,
} from './implementation-driver.js';
import { inspectGeneratedRule } from './inspector.js';
import type { ProcessPort } from './process.js';
import { createRuleScaffold, expectedRuleScaffold } from './scaffold.js';

/**
 * factory:implement — 定期タスクが実行する、実装の工程の 1 回分 (PRD 2026-12-02)。
 *
 * queued のジョブを引き取り、道具を持たない Claude (`claude -p`) に rule.ts と
 * rule.test.ts の中身を返させ、sandbox の中で検収して、PR を開く (pr_open にする)。
 * 段階ごとに状態ファイルに保存し、1 回の実行は残り時間で終えられる段階だけを進める
 * (§5.3 の (a))。Claude の呼び方は docs/specs/2027-01-01-claude-only-factory.md。
 *
 * 出力は、ジョブ・ルール・PR・依頼の番号、件数、決まった語だけ (受け入れ条件 11)。
 */

/** 1 回の実行の期限 (入口の番人は 9 分。build のあとに始まるので、それより短く)。 */
export const DEFAULT_BUDGET_MS = 510_000;
/** 同じ種類の段階の失敗が、何回の実行で続いたら知らせるか (M-7)。 */
export const FAILURE_NOTICE_RUNS = 3;
export const MAX_OPEN_RULE_PRS = 5;
/**
 * ジョブのせいではないので、回数に数えない失敗。ログイン切れや利用枠の上限が
 * 続いても、ジョブを止まった扱いにしない (続けば、実行の失敗として知らせる)。
 */
const UNCOUNTED_FAILURES: ReadonlySet<string> = new Set([
  'claude-auth',
  'claude-limit',
  'claude-missing',
  'claude-spawn',
  'claude-unavailable',
  'tools-present',
  'tools-unknown',
]);
const CLONE_TIMEOUT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 300_000;
const IMPLEMENT_MAX_MS = 480_000;
/** 同じ下書きの検収が、この回数続けて時間切れになったら、違反として扱う。 */
const MAX_VERIFY_TIMEOUTS = 2;
const VERIFY_MAX_MS = 300_000;
/** 段階を始めるのに要る、残り時間の目安。 */
export const STAGE_MINIMUM_MS = {
  claim: 90_000,
  prepare: 150_000,
  /** Claude の呼び出しのあと、同じ実行で検収まで進めるために残す時間。 */
  verifyReserve: 120_000,
  implement: 120_000,
  verify: 90_000,
  publish: 90_000,
} as const;

export interface FactoryImplementIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  jobs?: PipelineJobPort;
  inbox?: InboxClient;
  /** sandbox の外で実行するもの (git・gh・pnpm install・cp)。 */
  process?: ProcessPort;
  /** gh の読み取りと retry の git を実行する、信頼できる場所 (主のチェックアウト)。 */
  cwd?: string;
  implementer?: RuleImplementer;
  sandbox?: SandboxRunner;
  workRoot?: string;
  lockPath?: string;
  onLocked?: (release: () => void) => void;
  /** 検収の sandbox で読み取りを許す node の置き場所。 */
  nodeRoot?: string;
  /** 作業ディレクトリの複製 (テストで差し替える)。 */
  copyTree?: (source: string, destination: string) => Promise<void>;
}

/** ロックは作業の根に置く (定期実行と resolve で、同じ場所になるように)。 */
export function implementLockPath(workRoot: string): string {
  return join(workRoot, 'daifugo-factory-implement.lock');
}

/**
 * 作業の根 (IMPLEMENT_WORK_ROOT、なければ再起動で消えない
 * `~/Library/Caches/daifugo-together/factory-implement`) の実パス。定期実行と resolve で
 * 同じ関数を使う。手の経路 (implement:*) の既定 ($TMPDIR) は変えない。
 */
export function implementWorkRoot(
  env: NodeJS.ProcessEnv,
  override?: string,
): string {
  const value =
    override ??
    (env.IMPLEMENT_WORK_ROOT?.trim() ||
      join(homedir(), 'Library/Caches/daifugo-together/factory-implement'));
  if (!isAbsolute(value)) throw new FactoryError('config-work-root');
  try {
    mkdirSync(value, { recursive: true, mode: 0o700 });
    return realpathSync(value);
  } catch {
    throw new FactoryError('config-work-root');
  }
}

interface Context {
  io: FactoryImplementIo;
  admin: FactoryAdminClient;
  jobs: PipelineJobPort;
  inbox: InboxClient;
  process: ProcessPort;
  implementer: RuleImplementer;
  sandbox: SandboxRunner;
  repositoryUrl: string;
  cloneUrl: string;
  trustedCwd: string;
  workRoot: string;
  inboxDir: string;
  state: StationState;
  statePath: string;
  deadline: number;
  now: () => number;
  lines: string[];
  errors: number;
  ghChecked: boolean;
  /** この実行では、もう段階を進めない (Claude の時間切れなど)。 */
  stop: boolean;
  /** 答えたのに実行されていない依頼 (UNRESOLVED の行)。 */
  unresolved: string[];
  /** この実行で起きた失敗の種類 (続いた失敗の知らせに使う)。 */
  errorKinds: string[];
  /** 作業ディレクトリの複製 (テストで差し替える)。 */
  copy: (source: string, destination: string) => Promise<void>;
}

function remaining(context: Context): number {
  return context.deadline - context.now();
}

function save(context: Context): void {
  saveState(context.statePath, context.state);
}

function line(
  context: Context,
  entry: Pick<JobState, 'jobId' | 'ruleId'>,
  fields: string,
): void {
  context.lines.push(
    `IMPLEMENT job:${String(entry.jobId)} rule:${ruleNumber(entry.ruleId)} ${fields}`,
  );
}

function fail(context: Context, entry: JobState, kind: string): void {
  context.errors += 1;
  context.errorKinds.push(kind);
  line(context, entry, `stage:${entry.stage} error:${kind}`);
}

export async function runFactoryImplement(
  argv: readonly string[],
  io: FactoryImplementIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  const startedAt = now();
  try {
    checkArguments(argv, ['--inbox-dir'], []);
    const inboxDir = inboxDirFrom(argv, io.env);
    const repositoryUrl = repositoryUrlFrom(io.env);
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);
    const jobs =
      io.jobs ??
      new HttpPipelineJobPort({
        ...adminSettingsFromEnv(io.env),
        ...(io.fetch ? { fetch: io.fetch as unknown as typeof fetch } : {}),
      });
    const workRoot = implementWorkRoot(io.env, io.workRoot);
    const inbox =
      io.inbox ??
      new InboxClient({ dir: inboxDir, requestedBy: 'factory-implement' });
    const release = acquireLock(
      io.lockPath ?? implementLockPath(workRoot),
      now,
    );
    if (!release) {
      io.stdout('NONE\n');
      return 0;
    }
    io.onLocked?.(release);
    try {
      const path = statePath(workRoot);
      const processPort = deadlinePort(
        io.process ?? new TrackedProcessPort(),
        startedAt +
          budgetFrom(io.env.FACTORY_IMPLEMENT_BUDGET_MS, DEFAULT_BUDGET_MS),
        now,
      );
      const context: Context = {
        io,
        admin,
        jobs,
        inbox,
        process: processPort,
        implementer:
          io.implementer ?? new ClaudeImplementer(implementCaller(io.env)),
        sandbox: io.sandbox ?? new SandboxExecRunner(),
        repositoryUrl,
        cloneUrl: io.env.RULE_REPOSITORY_URL!.trim(),
        trustedCwd: io.cwd ?? repositoryRoot(),
        workRoot,
        inboxDir,
        state: loadState(path),
        statePath: path,
        deadline:
          startedAt +
          budgetFrom(io.env.FACTORY_IMPLEMENT_BUDGET_MS, DEFAULT_BUDGET_MS),
        now,
        lines: [],
        errors: 0,
        ghChecked: false,
        stop: false,
        unresolved: [],
        errorKinds: [],
        copy:
          io.copyTree ??
          ((source, destination) => copyTree(source, destination, processPort)),
      };
      let failure: string | null = null;
      try {
        await runLocked(context);
      } catch (error) {
        failure = errorKind(error);
      }
      context.lines.push(...context.unresolved.map((id) => `UNRESOLVED ${id}`));
      // 実行の全体が失敗で終わった回数を、続けて数える (N-13)。
      await countRunFailures(context, failure);
      if (context.lines.length === 0 && failure === null) {
        io.stdout('NONE\n');
        return 0;
      }
      // 積んだ行 (STUCK など) を先に出してから、全体の失敗を出す。
      if (context.lines.length > 0) {
        io.stdout(`${context.lines.join('\n')}\n`);
      }
      if (failure !== null) {
        io.stderr(`ERROR ${failure}\n`);
        return 1;
      }
      return context.errors > 0 ? 1 : 0;
    } finally {
      release();
    }
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  }
}

/**
 * sandbox の外の子プロセス (git・gh・pnpm・cp) の時間の上限を、1 回の実行の期限までに
 * 縮める。期限を過ぎていれば、起動せずに止める (再試行を含めて、期限を越えないため)。
 */
export function deadlinePort(
  inner: ProcessPort,
  deadline: number,
  now: () => number,
): ProcessPort {
  return {
    run: (input) => {
      const left = deadline - now();
      if (left <= 0) {
        return Promise.reject(new FactoryError('budget-exceeded'));
      }
      return inner.run({
        ...input,
        timeoutMs: Math.min(input.timeoutMs, left),
      });
    },
  };
}

/** 日本時間の日付 (YYYYMMDD)。 */
function tokyoDay(time: number): string {
  return new Date(time + 9 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
    .replaceAll('-', '');
}

/**
 * 実行の全体が失敗で終わった回数 (種類を問わない) を、状態ファイルで続けて数える。
 * 3 回続いたら、human-task の知らせを出す (1 日に 1 回まで)。成功した実行と、
 * 何もすることがなかった実行で 0 に戻す (N-13)。
 */
async function countRunFailures(
  context: Context,
  failure: string | null,
): Promise<void> {
  const kinds = [...context.errorKinds, ...(failure === null ? [] : [failure])];
  const previous = context.state.runFailures ?? {
    count: 0,
    kinds: [],
    notifiedDay: null,
  };
  if (kinds.length === 0) {
    context.state.runFailures = { ...previous, count: 0, kinds: [] };
    save(context);
    return;
  }
  const next = {
    count: previous.count + 1,
    kinds: [...new Set([...previous.kinds, ...kinds])].slice(-10),
    notifiedDay: previous.notifiedDay,
  };
  context.state.runFailures = next;
  save(context);
  const day = tokyoDay(context.now());
  if (next.count < FAILURE_NOTICE_RUNS || next.notifiedDay === day) return;
  try {
    const request = await context.inbox.addOnce({
      kind: 'human-task',
      options: [],
      ref: runFailureReference(day),
      body: renderRunFailureNotice({ runs: next.count, kinds: next.kinds }),
    });
    next.notifiedDay = day;
    save(context);
    context.lines.push(
      `ALERT runs:${String(next.count)} errors:${next.kinds.join(',')} request:${request.id}`,
    );
  } catch (error) {
    context.lines.push(
      `ALERT runs:${String(next.count)} errors:${next.kinds.join(',')} request:failed(${errorKind(error)})`,
    );
  }
}

function budgetFrom(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, fallback)
    : fallback;
}

// ---------------------------------------------------------------------------
// 状態の突き合わせ

async function runLocked(context: Context): Promise<void> {
  const listed = await context.admin.jobs(['implementing', 'pr_open']);
  // 一覧の行は版 (promptVersion) を持たないので、implementing のジョブは 1 件ずつ引く。
  const active: PipelineJob[] = [];
  for (const job of listed) {
    if (job.phase !== 'implementing') {
      active.push(job as PipelineJob);
      continue;
    }
    const item = await context.jobs.resume(job.id);
    if (item) active.push(item.job);
  }
  const byId = new Map(active.map((job) => [job.id, job]));
  let inboxRequests: InboxRequest[] | null = null;
  const requests = async (): Promise<InboxRequest[]> => {
    inboxRequests ??= await context.inbox.list();
    return inboxRequests;
  };

  // 1. 状態ファイルのジョブを、サーバーの状態に合わせる。
  const kept: JobState[] = [];
  for (const entry of context.state.jobs) {
    const job = byId.get(entry.jobId);
    if (entry.stage === 'claiming' && !job) {
      // queued のまま (サーバーを変える前に止まった) なら、引き取りをやり直す。
      const item = await context.jobs.resume(entry.jobId);
      if (item?.job.phase === 'queued') kept.push(entry);
      continue;
    }
    if (!job) {
      await removeJobRoot(context, entry);
      continue;
    }
    if (job.phase === 'pr_open') {
      // 公開まで済んでいた (状態を保存する前に止まった)。
      if (entry.stage === 'verified' && job.prNumber !== null) {
        line(context, entry, `stage:pr_open pr:${String(job.prNumber)}`);
      }
      await removeJobRoot(context, entry);
      continue;
    }
    if (job.attempt !== entry.attempt) {
      if (entry.adoptAttempt === job.attempt && job.branch === null) {
        // factory:implement-resolve の retry のあと。新しい試行を引き継ぐ。
        await removeJobRoot(context, entry);
        kept.push(
          newJobState(
            job.id,
            job.ruleId,
            job.attempt,
            'adopted',
            context.now(),
          ),
        );
      } else {
        // ほかの誰かが作り直した (開発者のセッションなど)。触れない。
        await removeJobRoot(context, entry);
      }
      continue;
    }
    if (
      entry.stage !== 'claiming' &&
      entry.stage !== 'adopted' &&
      job.promptVersion !== FACTORY_IMPLEMENTATION_PROMPT_VERSION
    ) {
      // 開発者のセッションが引き取り直した。触れない。
      await removeJobRoot(context, entry);
      continue;
    }
    kept.push(entry);
  }
  context.state.jobs = kept;

  // 2. 状態ファイルにないが、この工程の版 (cx02-v7) で implementing のジョブ
  //    (状態ファイルが消えた、壊れた)。止まって依頼を出したものは、止まったまま扱う。
  //    retry のあと (版もブランチもない) のジョブは、状態ファイルの印 (resolve が書く
  //    adoptAttempt) がなければ拾わない (開発者の implement:retry と見分けられないため)。
  for (const job of active) {
    if (job.phase !== 'implementing') continue;
    if (kept.some((entry) => entry.jobId === job.id)) continue;
    // retry のあと (版もブランチもない) で、この工程の依頼に retry と答えてあるのに、
    // 引き継ぐ印がないジョブ (状態ファイルが消えた)。誰にも進められていないので、
    // 知らせを 1 回だけ出す (N-12)。
    if (
      job.promptVersion === null &&
      job.branch === null &&
      job.attempt > 1 &&
      (await requests()).some((request) => {
        const target = stuckReferenceFrom(request.ref);
        return (
          request.kind === STUCK_KIND &&
          request.requestedBy === 'factory-implement' &&
          request.answerChoice === RETRY_CHOICE &&
          target?.jobId === job.id &&
          target.attempt === job.attempt - 1
        );
      })
    ) {
      await orphanNotice(context, job);
      continue;
    }
    if (job.promptVersion !== FACTORY_IMPLEMENTATION_PROMPT_VERSION) continue;
    if (job.branch === null) {
      // この工程の版なのに、scaffold のブランチがない (引き継げない)。
      await orphanNotice(context, job);
      continue;
    }
    const entry = newJobState(
      job.id,
      job.ruleId,
      job.attempt,
      'claimed',
      context.now(),
    );
    const stuck = (await requests()).find((request) => {
      const target = stuckReferenceFrom(request.ref);
      return (
        request.status !== 'withdrawn' &&
        target?.jobId === job.id &&
        target.attempt === job.attempt
      );
    });
    if (stuck) {
      entry.stage = 'stuck';
      entry.stuck = {
        event: stuckReferenceFrom(stuck.ref)!.event,
        requestId: stuck.id,
      };
    }
    kept.push(entry);
  }
  save(context);

  // 3. 止まったが、依頼をまだ出せていないもの。残しておいた違反の内容を載せて出し直す。
  for (const entry of kept) {
    if (entry.stage === 'stuck' && entry.stuck && !entry.stuck.requestId) {
      let violations: string | undefined;
      try {
        violations = await readFile(
          join(jobRoot(context.workRoot, entry), 'last-violations.txt'),
          'utf8',
        );
      } catch {
        violations = undefined;
      }
      const { event, message, secretKinds } = entry.stuck;
      await stuckRequest(context, entry, event, {
        ...(violations === undefined ? {} : { violations }),
        ...(message === undefined ? {} : { message }),
        ...(secretKinds === undefined ? {} : { secretKinds }),
      });
      if (entry.stuck.requestId) await removeJobRoot(context, entry);
    }
  }

  // 4. 答えたのに、ジョブが同じ試行の implementing のままの依頼。
  //    - retry・fail と答えた (factory:implement-resolve が実行されなかった、ERROR)
  //    - 文章だけで答えた (この依頼からは retry・fail を実行できない。設計側が扱う)
  //    実行はしない。同じ依頼は 24 時間に 1 回だけ知らせる。
  if (kept.some((entry) => entry.stage === 'stuck')) {
    const unresolved = (await requests())
      .filter((request) => {
        const target = stuckReferenceFrom(request.ref);
        const current = target ? byId.get(target.jobId) : undefined;
        return (
          REQUEST_ID.test(request.id) &&
          request.kind === STUCK_KIND &&
          request.status === 'answered' &&
          (request.answerChoice === RETRY_CHOICE ||
            request.answerChoice === FAIL_CHOICE ||
            request.answerChoice === null ||
            request.answerChoice === undefined) &&
          current?.phase === 'implementing' &&
          current.attempt === target!.attempt
        );
      })
      .map((request) => request.id);
    context.unresolved = throttleUnconfirmed(
      unresolved,
      join(context.workRoot, 'daifugo-factory-implement-notices.json'),
      context.now,
    );
  }

  // 5. 進めているジョブ (止まったものを除く)。なければ、条件を満たせば引き取る。
  let current = kept
    .filter((entry) => entry.stage !== 'stuck')
    .sort((a, b) => a.jobId - b.jobId)[0];
  if (!current) {
    if (remaining(context) < STAGE_MINIMUM_MS.claim) return;
    if ((await openRulePrCount(context)) >= MAX_OPEN_RULE_PRS) return;
    const item = await context.jobs.next();
    if (!item) return;
    // ログインが切れているあいだは、引き取らない (提案者に「実装中」と伝わった
    // まま止まるジョブを増やさないため)。
    await context.implementer.checkLogin();
    current = newJobState(
      item.job.id,
      item.job.ruleId,
      item.job.attempt,
      'claiming',
      context.now(),
    );
    // サーバーを変える前に、これから引き取るジョブを書く。
    context.state.jobs.push(current);
    save(context);
  } else if (current.stage === 'claiming') {
    // 前の実行が、サーバーを変える前に止まった。引き取りの続きでも確かめる。
    await context.implementer.checkLogin();
  }
  await advance(context, current);
}

const REQUEST_ID = /^R-\d{8}-[0-9a-f]{6}$/u;

/** 誰にも進められていない、この工程のジョブの知らせ (1 回だけ)。 */
async function orphanNotice(context: Context, job: PipelineJob): Promise<void> {
  const entry = { jobId: job.id, ruleId: job.ruleId };
  try {
    const request = await context.inbox.addOnce({
      kind: 'human-task',
      options: [],
      ref: orphanReference(job.id, job.attempt),
      body: renderOrphanNotice({
        jobId: job.id,
        ruleId: job.ruleId,
        attempt: job.attempt,
      }),
    });
    if (!request.existed) {
      context.lines.push(
        `ALERT job:${String(entry.jobId)} rule:${ruleNumber(entry.ruleId)} event:orphaned request:${request.id}`,
      );
    }
  } catch (error) {
    context.errors += 1;
    context.errorKinds.push(errorKind(error));
    context.lines.push(
      `ALERT job:${String(entry.jobId)} rule:${ruleNumber(entry.ruleId)} event:orphaned request:failed(${errorKind(error)})`,
    );
  }
}

async function removeJobRoot(context: Context, entry: JobState): Promise<void> {
  await rm(jobRoot(context.workRoot, entry), { recursive: true, force: true });
}

/** GitHub で開いているルールの PR の件数 (ラベル rule-change、base が main)。 */
async function openRulePrCount(context: Context): Promise<number> {
  let result: Awaited<ReturnType<ProcessPort['run']>>;
  try {
    result = await context.process.run({
      command: 'gh',
      args: [
        'pr',
        'list',
        '--state',
        'open',
        '--base',
        'main',
        '--label',
        'rule-change',
        '--limit',
        '100',
        '--json',
        'number',
      ],
      cwd: context.trustedCwd,
      timeoutMs: 60_000,
    });
  } catch {
    throw new FactoryError('gh-pr-list');
  }
  if (result.timedOut || result.exitCode !== 0) {
    throw new FactoryError('gh-pr-list');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new FactoryError('gh-pr-list');
  }
  if (!Array.isArray(parsed)) throw new FactoryError('gh-pr-list');
  return parsed.length;
}

async function checkGhLogin(context: Context): Promise<void> {
  if (context.ghChecked) return;
  try {
    await verifyGitHubPublisher({
      process: context.process,
      repositoryUrl: context.repositoryUrl,
      ...(context.io.env.RULE_PR_ALLOWED_AUTHORS
        ? { additionalAllowedAuthors: context.io.env.RULE_PR_ALLOWED_AUTHORS }
        : {}),
      cwd: context.trustedCwd,
    });
  } catch {
    throw new FactoryError('gh-login');
  }
  context.ghChecked = true;
}

// ---------------------------------------------------------------------------
// 段階

async function advance(context: Context, entry: JobState): Promise<void> {
  // 1 回の実行で、時間のあるかぎり段階を続けて進める。
  for (let step = 0; step < 20; step += 1) {
    const before = `${entry.stage}:${String(entry.round)}:${String(entry.runs)}:${String(entry.drafted)}`;
    try {
      const progressed = await advanceOnce(context, entry);
      entry.updatedAt = context.now();
      save(context);
      if (!progressed) return;
    } catch (error) {
      entry.updatedAt = context.now();
      save(context);
      fail(context, entry, errorKind(error));
      return;
    }
    if (
      context.stop ||
      !context.state.jobs.includes(entry) ||
      entry.stage === 'stuck'
    ) {
      return;
    }
    const after = `${entry.stage}:${String(entry.round)}:${String(entry.runs)}:${String(entry.drafted)}`;
    if (before === after) return;
  }
}

/** 1 つの段階を進める。時間が足りずに何もしなかったら false。 */
async function advanceOnce(
  context: Context,
  entry: JobState,
): Promise<boolean> {
  switch (entry.stage) {
    case 'claiming':
    case 'adopted':
      if (remaining(context) < STAGE_MINIMUM_MS.claim) return false;
      await claim(context, entry);
      return true;
    case 'claimed':
      if (remaining(context) < STAGE_MINIMUM_MS.prepare) return false;
      await prepare(context, entry);
      return true;
    case 'prepared':
      if (
        remaining(context) <
        (entry.drafted
          ? STAGE_MINIMUM_MS.verify
          : STAGE_MINIMUM_MS.implement + STAGE_MINIMUM_MS.verifyReserve)
      ) {
        return false;
      }
      await implementRound(context, entry);
      return true;
    case 'verified':
      if (remaining(context) < STAGE_MINIMUM_MS.publish) return false;
      await publish(context, entry);
      return true;
    case 'stuck':
      return false;
  }
}

async function resume(
  context: Context,
  entry: JobState,
): Promise<QueuedImplementation> {
  const item = await context.jobs.resume(entry.jobId);
  if (!item) throw new FactoryError('job-not-found');
  ruleDirectoryOf(item.job.ruleId);
  return item;
}

function dropEntry(context: Context, entry: JobState): void {
  context.state.jobs = context.state.jobs.filter(
    (candidate) => candidate !== entry,
  );
}

/** 引き取り: queued → implementing (scaffold を push する)。retry のあとも同じ。 */
async function claim(context: Context, entry: JobState): Promise<void> {
  const item = await resume(context, entry);
  const expected =
    entry.stage === 'claiming'
      ? item.job.phase === 'queued'
      : item.job.phase === 'implementing' && item.job.branch === null;
  if (!expected) {
    dropEntry(context, entry);
    return;
  }
  await checkGhLogin(context);
  const root = jobRoot(context.workRoot, entry);
  const publishDir = join(root, 'publish');
  await rm(publishDir, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  await cloneMain({
    process: context.process,
    repositoryUrl: context.cloneUrl,
    destination: publishDir,
    cwd: root,
    timeoutMs: Math.min(CLONE_TIMEOUT_MS, remaining(context)),
  });
  let prepared: Awaited<ReturnType<typeof prepareImplementation>>;
  try {
    prepared = await prepareImplementation({
      item,
      jobs: context.jobs,
      publisher: new GitImplementationPublisher({
        repoRoot: publishDir,
        process: context.process,
      }),
      rulesRoot: join(publishDir, 'packages/rules'),
      promptVersion: FACTORY_IMPLEMENTATION_PROMPT_VERSION,
    });
  } catch {
    throw new FactoryError('scaffold-push');
  }
  if (prepared.status !== 'prepared') {
    // ほかの誰かが先に引き取った。触れない。
    dropEntry(context, entry);
    await rm(root, { recursive: true, force: true });
    return;
  }
  entry.attempt = prepared.job.attempt;
  entry.stage = 'claimed';
  line(context, entry, `stage:claimed attempt:${String(entry.attempt)}`);
}

/** 準備: base/ (clone と install)。検収のたびに base/ から複製を作る。 */
async function prepare(context: Context, entry: JobState): Promise<void> {
  const item = await resume(context, entry);
  const root = jobRoot(context.workRoot, entry);
  const base = join(root, 'base');
  await rm(base, { recursive: true, force: true });
  for (const name of ['accepted', 'draft', 'last-violations.txt']) {
    await rm(join(root, name), { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await cloneMain({
    process: context.process,
    repositoryUrl: context.cloneUrl,
    destination: base,
    cwd: root,
    timeoutMs: Math.min(CLONE_TIMEOUT_MS, remaining(context)),
  });
  await installDependencies({
    process: context.process,
    directory: base,
    timeoutMs: Math.min(INSTALL_TIMEOUT_MS, remaining(context)),
  });
  // base に scaffold を置いてから複製する (Claude に渡す内容と verify/ が同じ meta・SPEC を持つ)。
  await createRuleScaffold(item, join(base, 'packages/rules'));
  entry.stage = 'prepared';
  entry.round = 0;
  entry.runs = 0;
  entry.drafted = false;
  entry.violations = false;
  entry.hashes = null;
  line(context, entry, `stage:prepared attempt:${String(entry.attempt)}`);
}

/** 実装と検収を 1 回ずつ。 */
async function implementRound(
  context: Context,
  entry: JobState,
): Promise<void> {
  const item = await resume(context, entry);
  if (item.job.phase !== 'implementing') {
    dropEntry(context, entry);
    return;
  }
  const root = jobRoot(context.workRoot, entry);
  const ruleDirectory = ruleDirectoryOf(item.job.ruleId);
  const base = join(root, 'base');
  if (!(await isDirectory(base))) {
    // 作業ディレクトリが消えた。準備からやり直す (M-7)。
    restart(context, entry);
    return;
  }

  // 1. 前回の続き。下書きがあって検収がまだなら、Claude を呼び直さない。
  let draft = await readDraft(root);
  if (entry.drafted && draft === null) {
    // 下書きが消えた。もう一度呼ぶ時間があるかから見直す。
    entry.drafted = false;
    return;
  }
  if (!entry.drafted) {
    const violations = entry.violations ? await lastViolations(root) : null;
    if (entry.runs >= MAX_RUNS) {
      await stuck(context, entry, item, 'verify-exhausted', {
        ...(violations === null ? {} : { violations }),
      });
      return;
    }
    const result = await callImplementer(
      context,
      entry,
      buildImplementPrompt({
        ruleDirectory,
        references: await readReferences(base, item.job.ruleId, item.spec),
        meta: await readFile(join(base, ruleDirectory, 'meta.json'), 'utf8'),
        spec: await readFile(join(base, ruleDirectory, 'SPEC.json'), 'utf8'),
        previous: draft,
        violations,
      }),
    );
    if (result.status === 'timeout') {
      // 次の実行が、同じ内容でもう一度呼ぶ。この実行では、もう進めない。
      context.stop = true;
      line(
        context,
        entry,
        `stage:implementing attempt:${String(entry.attempt)} round:${String(entry.round + 1)} claude:timeout`,
      );
      return;
    }
    if (result.status === 'vocabulary-gap') {
      await stuck(context, entry, item, 'vocabulary-gap', {
        message: result.message,
      });
      return;
    }
    line(
      context,
      entry,
      `stage:implemented attempt:${String(entry.attempt)} round:${String(entry.round + 1)}`,
    );
    if (result.status === 'malformed') {
      // 前回の 2 ファイルの違反は、まだ直っていないので残す。
      const unsolved = (violations ?? '')
        .split('\n')
        .filter((text) => text !== '' && !text.startsWith(MALFORMED_PREFIX));
      await rejected(context, entry, item, [result.reason, ...unsolved]);
      return;
    }
    draft = result.files;
    await writeDraft(root, draft);
    entry.drafted = true;
    entry.verifyTimeouts = 0;
    save(context);
  }

  // 2. 検収。
  if (remaining(context) < STAGE_MINIMUM_MS.verify) {
    // 時間が足りない。次の実行が、保存した下書きから検収する。
    context.stop = true;
    return;
  }
  let violations: string[];
  try {
    violations = await verify(context, entry, item, draft!, ruleDirectory);
  } catch (error) {
    if (!(error instanceof VerifyTimeoutError)) throw error;
    entry.verifyTimeouts += 1;
    // 1 回目は、実行の残り時間や Mac のスリープのせいかもしれない。下書きを残し、
    // 次の実行が、時間のあるところから検収し直す。同じ下書きで続けば違反にする。
    if (entry.verifyTimeouts < MAX_VERIFY_TIMEOUTS) throw error;
    violations = [error.violation];
  }
  entry.drafted = false;
  if (violations.length === 0) {
    entry.stage = 'verified';
    line(context, entry, `stage:verified attempt:${String(entry.attempt)}`);
    return;
  }
  await rejected(context, entry, item, violations);
}

/** Claude を 1 回呼ぶ。ジョブのせいでない失敗だけは、回数に数えない。 */
async function callImplementer(
  context: Context,
  entry: JobState,
  prompt: string,
): Promise<ImplementResult> {
  // 呼び出しの途中で止められても数えるように、呼ぶ前に足して保存する。
  entry.runs += 1;
  save(context);
  try {
    return await context.implementer.run({
      prompt,
      timeoutMs: Math.max(
        60_000,
        Math.min(
          IMPLEMENT_MAX_MS,
          remaining(context) - STAGE_MINIMUM_MS.verifyReserve,
        ),
      ),
    });
  } catch (error) {
    if (UNCOUNTED_FAILURES.has(errorKind(error))) {
      entry.runs -= 1;
      save(context);
    }
    throw error;
  }
}

/** 検収に通らなかった。違反を残し、次の呼び出しで直させる (上限なら止まる)。 */
async function rejected(
  context: Context,
  entry: JobState,
  item: QueuedImplementation,
  violations: readonly string[],
): Promise<void> {
  entry.round += 1;
  entry.drafted = false;
  entry.violations = true;
  const text = violations.join('\n').slice(0, 16_000);
  await writeFile(
    join(jobRoot(context.workRoot, entry), 'last-violations.txt'),
    text,
    { mode: 0o600 },
  );
  line(
    context,
    entry,
    `stage:rejected attempt:${String(entry.attempt)} round:${String(entry.round)}`,
  );
  if (entry.round >= MAX_ROUNDS) {
    await stuck(context, entry, item, 'verify-exhausted', { violations: text });
  }
}

async function lastViolations(root: string): Promise<string | null> {
  try {
    return await readFile(join(root, 'last-violations.txt'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 下書き (Claude が返した 2 ファイル)。スクリプトだけが書く場所に置き、ここでは
 * 実行しない。2 つそろっていなければ、ないものとして扱う。
 */
async function readDraft(root: string): Promise<RuleFiles | null> {
  const files = {} as Record<RuleFileName, string>;
  for (const name of RULE_FILES) {
    try {
      files[name] = await readFile(join(root, 'draft', name), 'utf8');
    } catch {
      return null;
    }
  }
  return files;
}

async function writeDraft(root: string, files: RuleFiles): Promise<void> {
  const directory = join(root, 'draft');
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { mode: 0o700 });
  for (const name of RULE_FILES) {
    await writeFile(join(directory, name), files[name], { mode: 0o600 });
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 作業ディレクトリや検収を通った内容が消えたら、準備からやり直す (M-7)。 */
function restart(context: Context, entry: JobState): void {
  entry.stage = 'claimed';
  entry.hashes = null;
  line(context, entry, `stage:restart attempt:${String(entry.attempt)}`);
}

/** 下書きの 2 ファイルを、新しい verify-<n>/ の sandbox で整形してから検収する。 */
async function verify(
  context: Context,
  entry: JobState,
  item: QueuedImplementation,
  draft: RuleFiles,
  ruleDirectory: string,
): Promise<string[]> {
  const root = jobRoot(context.workRoot, entry);
  const oversized = RULE_FILES.filter(
    (name) => Buffer.byteLength(draft[name]) > RULE_FILE_LIMITS[name],
  );
  if (oversized.length > 0) {
    return oversized.map(
      (name) => `${name}: exceeds ${String(RULE_FILE_LIMITS[name])} bytes`,
    );
  }

  const verifyDir = join(root, `verify-${String(entry.runs)}`);
  await rm(verifyDir, { recursive: true, force: true });
  try {
    await context.copy(join(root, 'base'), verifyDir);
    const rulesRoot = join(verifyDir, 'packages/rules');
    const scaffold = expectedRuleScaffold(item, rulesRoot);
    for (const name of RULE_FILES) {
      await writeFile(join(scaffold.directory, name), draft[name], {
        flag: 'wx',
      });
    }
    const real = realpathSync(verifyDir);
    const shared = {
      workspace: real,
      readable: [context.io.nodeRoot ?? nodeInstallRoot()],
      unreadable: [
        homedir(),
        context.trustedCwd,
        context.inboxDir,
        realpathSync(tmpdir()),
        '/private/tmp',
        '/Volumes',
        context.workRoot,
      ],
    };
    // 整形。Claude はコマンドを実行できないので、スクリプトが prettier をかける
    // (ルールのコードは実行しない)。このあとの検収では、2 ファイルを書き換えさせない。
    const unformatted = await formatInSandbox({
      runner: context.sandbox,
      policy: shared,
      root: real,
      ruleDirectory,
      timeoutMs: Math.min(VERIFY_MAX_MS, remaining(context)),
    });
    if (unformatted.length > 0) return unformatted;
    const files = new Map<RuleFileName, Buffer>();
    for (const name of RULE_FILES) {
      const read = await readGeneratedFile(real, ruleDirectory, name);
      if (read.status !== 'ok') {
        return [
          read.status === 'invalid'
            ? read.reason
            : `${name}: required file is missing`,
        ];
      }
      files.set(name, read.content);
    }
    // 次の呼び出しに渡す内容を、違反の行番号と合う整形後の内容にそろえる。
    await writeDraft(root, {
      'rule.ts': files.get('rule.ts')!.toString('utf8'),
      'rule.test.ts': files.get('rule.test.ts')!.toString('utf8'),
    });
    const inspected = await inspectGeneratedRule(scaffold);
    if (!inspected.ok) return inspected.violations;
    const policy: SandboxPolicy = {
      ...shared,
      // 書けるのは、検収が書く必要のある場所だけ (node_modules の道具、設定、
      // packages/ の下のソースには書けない)。
      writable: VERIFY_WRITABLE,
      // 検収の対象の 2 ファイル (と親のディレクトリ) への書き込みを断る (M-3)。
      protectedFiles: RULE_FILES.map((name) => join(real, ruleDirectory, name)),
    };
    const found = await verifyInSandbox({
      runner: context.sandbox,
      policy,
      root: real,
      ruleDirectory,
      timeoutMs: Math.min(VERIFY_MAX_MS, remaining(context)),
      now: context.now,
      // 各 step のあとで、2 ファイルが検収の前に読んだ内容のままか確かめる。
      afterStep: async () => {
        const changed: string[] = [];
        for (const [name, content] of files) {
          const read = await readGeneratedFile(real, ruleDirectory, name);
          if (read.status !== 'ok' || !read.content.equals(content)) {
            changed.push(
              `${name}: verify-tampered (changed during verification)`,
            );
          }
        }
        return changed;
      },
    });
    if (found.length > 0) return found;
    // 検収を通った内容を、作業ディレクトリの外 (accepted/) に写し、ハッシュを持つ。
    const accepted = join(root, 'accepted');
    await rm(accepted, { recursive: true, force: true });
    await mkdir(accepted, { mode: 0o700 });
    const hashes = {} as Record<RuleFileName, string>;
    for (const [name, content] of files) {
      await writeFile(join(accepted, name), content, { mode: 0o600 });
      hashes[name] = sha256(content);
    }
    entry.hashes = hashes as JobState['hashes'];
    return [];
  } finally {
    await rm(verifyDir, { recursive: true, force: true });
  }
}

/** 公開: 秘密の検査 → publish/ に写して commit・push・PR → pr_open。 */
async function publish(context: Context, entry: JobState): Promise<void> {
  const item = await resume(context, entry);
  if (item.job.phase !== 'implementing') {
    dropEntry(context, entry);
    return;
  }
  const root = jobRoot(context.workRoot, entry);
  const ruleDirectory = ruleDirectoryOf(item.job.ruleId);
  const accepted = new Map<RuleFileName, Buffer>();
  for (const name of RULE_FILES) {
    let content: Buffer;
    try {
      content = await readFile(join(root, 'accepted', name));
    } catch {
      // 検収を通った内容が消えた。準備からやり直す (M-7)。
      restart(context, entry);
      return;
    }
    if (!entry.hashes || sha256(content) !== entry.hashes[name]) {
      restart(context, entry);
      return;
    }
    accepted.set(name, content);
  }
  // 秘密の検査 (受け入れ条件 6)。
  const values = secretValues(context.io.env);
  const secretKinds = [
    ...new Set(
      [...accepted.values()].flatMap((content) =>
        findSecrets(content.toString('utf8'), values),
      ),
    ),
  ].sort();
  if (secretKinds.length > 0) {
    await stuck(context, entry, item, 'secret-found', { secretKinds });
    return;
  }
  await checkGhLogin(context);
  const publishDir = join(root, 'publish');
  await rm(publishDir, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  await cloneMain({
    process: context.process,
    repositoryUrl: context.cloneUrl,
    destination: publishDir,
    cwd: root,
    timeoutMs: Math.min(CLONE_TIMEOUT_MS, remaining(context)),
  });
  const publisher = new GitImplementationPublisher({
    repoRoot: publishDir,
    process: context.process,
  });
  if (item.job.branch === null || item.job.scaffoldSha === null) {
    throw new FactoryError('job-not-prepared');
  }
  const published = {
    branch: item.job.branch,
    scaffoldSha: item.job.scaffoldSha,
  };
  let pullRequest: { prNumber: number; headSha: string } | null;
  try {
    // scaffold のブランチを取り直す (すでに push した実装の commit があれば、それ)。
    const scaffold = await createRuleScaffold(
      item,
      join(publishDir, 'packages/rules'),
    );
    const branch = await publisher.publish({ item, scaffold });
    if (branch.branch !== published.branch) {
      throw new FactoryError('branch-mismatch');
    }
    const head = await gitHead(context, publishDir);
    if (head === published.scaffoldSha) {
      for (const [name, content] of accepted) {
        await writeFile(join(publishDir, ruleDirectory, name), content, {
          flag: 'wx',
        });
      }
    }
    // push する 2 ファイルが、検収を通った 2 ファイルと同じ内容であること。
    for (const [name, content] of accepted) {
      const written = await readFile(join(publishDir, ruleDirectory, name));
      if (sha256(written) !== sha256(content)) {
        throw new FactoryError('published-content-mismatch');
      }
    }
    pullRequest =
      head === published.scaffoldSha
        ? await publisher.publishImplementation({
            item,
            scaffold,
            ...published,
          })
        : await publisher.recoverImplementation({
            item,
            scaffold,
            ...published,
          });
  } catch (error) {
    if (error instanceof FactoryError) throw error;
    throw new FactoryError('publish-failed');
  }
  if (!pullRequest) throw new FactoryError('publish-failed');
  const opened = await context.jobs.update(item.job.id, {
    from: 'implementing',
    to: 'pr_open',
    prNumber: pullRequest.prNumber,
    headSha: pullRequest.headSha,
  });
  if (opened.status !== 'updated') throw new FactoryError('job-update');
  dropEntry(context, entry);
  await rm(root, { recursive: true, force: true });
  line(context, entry, `stage:pr_open pr:${String(pullRequest.prNumber)}`);
}

async function gitHead(context: Context, directory: string): Promise<string> {
  const result = await context.process.run({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: directory,
    timeoutMs: 60_000,
  });
  const head = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{40}$/u.test(head)) {
    throw new FactoryError('git-rev-parse');
  }
  return head;
}

// ---------------------------------------------------------------------------
// 止まったとき (受け入れ条件 9)

async function stuck(
  context: Context,
  entry: JobState,
  item: QueuedImplementation,
  event: StuckEvent,
  details: {
    violations?: string;
    message?: string;
    secretKinds?: readonly string[];
  },
): Promise<void> {
  entry.stage = 'stuck';
  // 依頼を出せなかったときに、次の実行が同じ理由を載せて出し直せるように残す。
  entry.stuck = {
    event,
    requestId: null,
    ...(details.message === undefined ? {} : { message: details.message }),
    ...(details.secretKinds === undefined
      ? {}
      : { secretKinds: [...details.secretKinds] }),
  };
  save(context);
  await stuckRequest(context, entry, event, details, item);
  // 依頼を出せたら、作業ディレクトリを消す (作り直すときは、新しい試行の
  // ディレクトリを作る)。出せなければ残す (次の実行が、違反の内容を載せて出し直す)。
  if (entry.stuck?.requestId) await removeJobRoot(context, entry);
}

async function stuckRequest(
  context: Context,
  entry: JobState,
  event: StuckEvent,
  details: {
    violations?: string;
    message?: string;
    secretKinds?: readonly string[];
  },
  known?: QueuedImplementation,
): Promise<void> {
  try {
    const item = known ?? (await resume(context, entry));
    const values = secretValues(context.io.env);
    const redact = (text: string | undefined): string | null =>
      text === undefined
        ? null
        : findSecrets(text, values).length > 0
          ? '(秘密の形の文字列を含むため、載せていない)'
          : text;
    const id = await context.inbox.addOnce({
      kind: stuckKind(event),
      options: stuckOptions(event, item.job),
      ref: stuckReference(entry.jobId, entry.attempt, event),
      body: renderStuckRequest({
        item,
        event,
        round: entry.round,
        runs: entry.runs,
        violations: redact(details.violations),
        message: redact(details.message),
        secretKinds: details.secretKinds ?? [],
      }),
    });
    entry.stuck = { event, requestId: id.id };
    save(context);
    context.lines.push(
      `STUCK job:${String(entry.jobId)} rule:${ruleNumber(entry.ruleId)} event:${event} request:${id.id}`,
    );
  } catch (error) {
    context.errors += 1;
    context.lines.push(
      `STUCK job:${String(entry.jobId)} rule:${ruleNumber(entry.ruleId)} event:${event} request:failed(${errorKind(error)})`,
    );
  }
}
