import { constants, mkdirSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

import type { PipelineJob, QueuedImplementation } from '@daifugo/server';

import {
  CodexCliImplementer,
  implementationPrompt,
  type CodexImplementer,
} from './codex-exec.js';
import { errorKind, FactoryError } from './factory-errors.js';
import {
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
  removeInstructionFiles,
  RULE_FILES,
  ruleDirectoryOf,
  secretValues,
  sha256,
  TrackedProcessPort,
  unexpectedRuleEntries,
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
  nodeInstallRoot,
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
 * queued のジョブを引き取り、`codex exec` に rule.ts と rule.test.ts を書かせ、
 * sandbox の中で検収して、PR を開く (pr_open にする)。段階ごとに状態ファイルに
 * 保存し、1 回の実行は残り時間で終えられる段階だけを進める (§5.3 の (a))。
 *
 * 出力は、ジョブ・ルール・PR・依頼の番号、件数、決まった語だけ (受け入れ条件 11)。
 */

/** 1 回の実行の期限 (入口の番人は 9 分。build のあとに始まるので、それより短く)。 */
export const DEFAULT_BUDGET_MS = 510_000;
/** 同じ種類の段階の失敗が、何回の実行で続いたら知らせるか (M-7)。 */
export const FAILURE_NOTICE_RUNS = 3;
export const MAX_OPEN_RULE_PRS = 5;
/** 1 つの試行で、検収に通らなかったら止まるまでの回数。 */
export const MAX_ROUNDS = 3;
/** 1 つの試行で、Codex を実行してよい回数 (時間切れの続きも数える)。 */
export const MAX_CODEX_RUNS = 6;
const CLONE_TIMEOUT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 60_000;
const CODEX_MAX_MS = 480_000;
const VERIFY_MAX_MS = 300_000;
/** 段階を始めるのに要る、残り時間の目安。 */
export const STAGE_MINIMUM_MS = {
  claim: 90_000,
  prepare: 150_000,
  /** Codex の実行のあと、同じ実行で検収まで進めるために残す時間。 */
  verifyReserve: 120_000,
  codex: 120_000,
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
  codex?: CodexImplementer;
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
  codex: CodexImplementer;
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
  /** この実行では、もう段階を進めない (Codex の時間切れなど)。 */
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
        codex: io.codex ?? new CodexCliImplementer({ env: io.env }),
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

  // 2. 状態ファイルにないが、この工程の版 (cx02-v6) で implementing のジョブ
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
      await stuckRequest(context, entry, entry.stuck.event, {
        ...(violations === undefined ? {} : { violations }),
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
    // 引き取る前に、Codex の sandbox を確かめる (確かめが通らない状態で、
    // 待ち行列のジョブを順に止めないため)。
    await probeBeforeClaim(context);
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

async function probeBeforeClaim(context: Context): Promise<void> {
  const workspace = join(context.workRoot, 'daifugo-factory-implement-probe');
  await rm(workspace, { recursive: true, force: true });
  await mkdir(join(workspace, 'ws', '.codex-tmp'), { recursive: true });
  try {
    await context.codex.probe({
      workspace: join(workspace, 'ws'),
      scratch: workspace,
      systemTmp: tmpdir(),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    const kind = errorKind(error);
    throw new FactoryError(
      kind === 'codex-missing' ? kind : 'sandbox-unverified',
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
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
    const before = `${entry.stage}:${String(entry.round)}:${String(entry.codexRuns)}`;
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
    const after = `${entry.stage}:${String(entry.round)}:${String(entry.codexRuns)}`;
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
        STAGE_MINIMUM_MS.codex + STAGE_MINIMUM_MS.verifyReserve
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

/** 準備: base/ (clone と install)。codex/ は Codex を起動するたびに base/ から作る。 */
async function prepare(context: Context, entry: JobState): Promise<void> {
  const item = await resume(context, entry);
  const root = jobRoot(context.workRoot, entry);
  const base = join(root, 'base');
  await rm(base, { recursive: true, force: true });
  // 前の Codex の作業ディレクトリ (状態ファイルが消えて名前がわからないものも) を消す。
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (/^codex(-|$)/u.test(name)) {
      await rm(join(root, name), { recursive: true, force: true });
    }
  }
  entry.codexDir = null;
  await rm(join(root, 'accepted'), { recursive: true, force: true });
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
  // base に scaffold を置いてから複製する (codex/ と verify/ が同じ meta・SPEC を持つ)。
  await createRuleScaffold(item, join(base, 'packages/rules'));
  entry.stage = 'prepared';
  entry.round = 0;
  entry.codexRuns = 0;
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
  if (entry.codexRuns >= MAX_CODEX_RUNS) {
    await stuck(context, entry, item, 'verify-exhausted', {});
    return;
  }
  if (!(await isDirectory(join(root, 'base')))) {
    // 作業ディレクトリが消えた。準備からやり直す (M-7)。
    restart(context, entry);
    return;
  }

  // 0. 新しい codex/ を、Codex が触れていない base/ から作る (I-1)。前の codex/ から
  //    引き継ぐのは、安全に読み出した 2 ファイルの内容だけ。VIOLATIONS.txt と
  //    TMPDIR は、スクリプトが新しく作る。古い codex/ は、リンクを辿らずに消す。
  const codex = await freshCodexWorkspace(context, entry, root, ruleDirectory);

  // 1. 起動ごとの確かめ (確かめられなければ、何も写さずに止まる)。
  try {
    await context.codex.probe({
      workspace: codex,
      scratch: root,
      systemTmp: tmpdir(),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    const kind = errorKind(error);
    if (kind === 'codex-missing') throw error;
    await stuck(context, entry, item, 'sandbox-unverified', {
      sandboxKind: kind,
    });
    return;
  }

  // 2. Codex の実行。基盤の失敗 (認証、起動の失敗など) で throw したときは数えない。
  let result: Awaited<ReturnType<CodexImplementer['run']>>;
  try {
    result = await context.codex.run({
      workspace: codex,
      prompt: implementationPrompt(ruleDirectory, entry.violations),
      timeoutMs: Math.max(
        60_000,
        Math.min(
          CODEX_MAX_MS,
          remaining(context) - STAGE_MINIMUM_MS.verifyReserve,
        ),
      ),
    });
  } catch (error) {
    const kind = errorKind(error);
    if (kind === 'tools-present' || kind === 'codex-approval') {
      entry.codexRuns += 1;
      await stuck(context, entry, item, 'sandbox-unverified', {
        sandboxKind: kind,
      });
      return;
    }
    throw error;
  }
  entry.codexRuns += 1;
  save(context);
  if (result.status === 'timeout') {
    // 次の実行が、同じ codex/ で続ける。この実行では、もう進めない。
    context.stop = true;
    line(
      context,
      entry,
      `stage:implementing attempt:${String(entry.attempt)} round:${String(entry.round + 1)} codex:timeout`,
    );
    return;
  }
  if (result.vocabularyGap) {
    await stuck(context, entry, item, 'vocabulary-gap', {
      codexMessage: result.finalMessage,
    });
    return;
  }
  line(
    context,
    entry,
    `stage:implemented attempt:${String(entry.attempt)} round:${String(entry.round + 1)}`,
  );

  // 3. 検収。
  if (remaining(context) < STAGE_MINIMUM_MS.verify) {
    // 時間が足りない。次の実行で、同じ codex/ から Codex をもう一度動かす
    // (検収は Codex の実行の直後にしか行わない)。
    context.stop = true;
    return;
  }
  const violations = await verify(context, entry, item, codex, ruleDirectory);
  if (violations.length === 0) {
    entry.stage = 'verified';
    line(context, entry, `stage:verified attempt:${String(entry.attempt)}`);
    return;
  }
  entry.round += 1;
  const text = violations.join('\n').slice(0, 16_000);
  // 作業の根 (codex/ の外) に書く。次の Codex の起動で、新しい codex/ に写す。
  await rm(join(root, 'last-violations.txt'), { force: true });
  await writeFile(join(root, 'last-violations.txt'), text, {
    mode: 0o600,
    flag: 'wx',
  });
  entry.violations = true;
  line(
    context,
    entry,
    `stage:rejected attempt:${String(entry.attempt)} round:${String(entry.round)}`,
  );
  if (entry.round >= MAX_ROUNDS) {
    await stuck(context, entry, item, 'verify-exhausted', { violations: text });
  }
}

/**
 * from から to までの各階層が、リンクでない通常のディレクトリであることを確かめ、
 * to の実パスを返す。
 */
async function plainDirectoryChain(from: string, to: string): Promise<string> {
  const relativePath = relative(from, to);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new FactoryError('workspace-link');
  }
  let current = from;
  for (const part of ['', ...relativePath.split(sep).filter(Boolean)]) {
    current = part === '' ? current : join(current, part);
    if (!(await isDirectory(current))) throw new FactoryError('workspace-link');
  }
  return realpathSync(to);
}

/** 新しく作るファイルとして書き (リンクを辿らない)、実パスが root の中にあることを確かめる。 */
async function writeInside(
  root: string,
  path: string,
  content: Buffer | string,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  if (!realpathSync(path).startsWith(`${root}/`)) {
    throw new FactoryError('workspace-link');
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

/**
 * 新しい codex-<n>/ を作る (M-8)。名前は試行の中で使ったことのないもの (連番) にする
 * (古い sandbox のプロセスが生き残っていても、パスで決まる規則が新しいディレクトリに
 * 届かないように)。前の codex-<n>/ からは 2 ファイルを内容として読み出し、リンクを
 * 辿らずに消す。書く前に、作業の根からルールのディレクトリまでの各階層がリンクでない
 * 通常のディレクトリであることを確かめ、書いたあとで実際のパスが新しい codex-<n>/ の
 * 中にあることを確かめる。
 */
async function freshCodexWorkspace(
  context: Context,
  entry: JobState,
  root: string,
  ruleDirectory: string,
): Promise<string> {
  const carried = new Map<RuleFileName, Buffer>();
  if (entry.codexDir !== null) {
    const previous = join(root, entry.codexDir);
    if (await isDirectory(previous)) {
      for (const name of RULE_FILES) {
        const read = await readGeneratedFile(previous, ruleDirectory, name);
        if (read.status === 'ok') carried.set(name, read.content);
      }
    }
    await rm(previous, { recursive: true, force: true });
  }
  entry.codexSerial += 1;
  // 連番に乱数を足す (状態ファイルが消えて連番が戻っても、同じ名前にならない)。
  const name = `codex-${String(entry.codexSerial)}-${randomBytes(4).toString('hex')}`;
  const codex = join(root, name);
  // 使ったことのない名前であること (あれば、作らずに止める)。
  try {
    await lstat(codex);
    throw new FactoryError('workspace-reused');
  } catch (error) {
    if (error instanceof FactoryError) throw error;
  }
  entry.codexDir = name;
  save(context);
  await context.copy(join(root, 'base'), codex);
  await removeInstructionFiles(codex);
  const real = await plainDirectoryChain(context.workRoot, codex);
  await mkdir(join(codex, '.codex-tmp'));
  await plainDirectoryChain(context.workRoot, join(codex, '.codex-tmp'));
  if (carried.size > 0) {
    await plainDirectoryChain(context.workRoot, join(codex, ruleDirectory));
  }
  for (const [file, content] of carried) {
    await writeInside(real, join(codex, ruleDirectory, file), content);
  }
  if (entry.violations) {
    let text: string;
    try {
      text = await readFile(join(root, 'last-violations.txt'), 'utf8');
    } catch {
      text = '';
    }
    await writeInside(real, join(codex, 'VIOLATIONS.txt'), `${text}\n`);
  }
  return codex;
}

/** codex/ から 2 ファイルを内容として取り出し、新しい verify-<n>/ の sandbox で検収する。 */
async function verify(
  context: Context,
  entry: JobState,
  item: QueuedImplementation,
  codex: string,
  ruleDirectory: string,
): Promise<string[]> {
  const root = jobRoot(context.workRoot, entry);
  const violations: string[] = [];
  const files = new Map<RuleFileName, Buffer>();
  for (const name of RULE_FILES) {
    const read = await readGeneratedFile(codex, ruleDirectory, name);
    if (read.status === 'ok') files.set(name, read.content);
    else if (read.status === 'missing') {
      violations.push(`${name}: required file is missing`);
    } else violations.push(read.reason);
  }
  for (const name of await unexpectedRuleEntries(codex, ruleDirectory)) {
    violations.push(`${name}: unexpected generated path`);
  }
  if (violations.length > 0) return violations;

  const verifyDir = join(root, `verify-${String(entry.codexRuns)}`);
  await rm(verifyDir, { recursive: true, force: true });
  try {
    await context.copy(join(root, 'base'), verifyDir);
    const rulesRoot = join(verifyDir, 'packages/rules');
    const scaffold = expectedRuleScaffold(item, rulesRoot);
    for (const [name, content] of files) {
      await writeFile(join(scaffold.directory, name), content, { flag: 'wx' });
    }
    const inspected = await inspectGeneratedRule(scaffold);
    if (!inspected.ok) return inspected.violations;
    const real = realpathSync(verifyDir);
    const policy: SandboxPolicy = {
      workspace: real,
      // 書けるのは、検収が書く必要のある場所だけ (node_modules の道具、設定、
      // packages/ の下のソースには書けない)。
      writable: VERIFY_WRITABLE,
      // 検収の対象の 2 ファイル (と親のディレクトリ) への書き込みを断る (M-3)。
      protectedFiles: RULE_FILES.map((name) => join(real, ruleDirectory, name)),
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
    codexMessage?: string;
    secretKinds?: readonly string[];
    sandboxKind?: string;
  },
): Promise<void> {
  entry.stage = 'stuck';
  entry.stuck = { event, requestId: null };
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
    codexMessage?: string;
    secretKinds?: readonly string[];
    sandboxKind?: string;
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
        codexRuns: entry.codexRuns,
        violations: redact(details.violations),
        codexMessage: redact(details.codexMessage),
        secretKinds: details.secretKinds ?? [],
        sandboxKind: details.sandboxKind ?? null,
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
