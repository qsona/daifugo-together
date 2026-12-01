import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PendingSideJudgement } from '@daifugo/server';

import {
  ClaudeCliCaller,
  judgeWithClaude,
  type ClaudeCaller,
} from './claude-judge.js';
import { errorKind, FactoryError } from './factory-errors.js';
import {
  adminClientFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  type FactoryAdminClient,
  type FetchLike,
} from './factory-io.js';
import {
  planJudgementRequest,
  referenceFor,
  renderJudgementRequest,
} from './factory-request.js';

/**
 * factory:judge — 定期タスクが実行する、審査の工程の 1 回分。
 *
 * 1. 審査を待つ提案を、古い順に上限まで取る (Codex の側と Claude の側)。
 * 2. Codex の側を既存の `judge` と同じ処理 (子プロセス) で、Claude の側を
 *    `claude -p` で審査し、既存の API で記録する。
 * 3. 照合が済み、提案がまだ審査待ちで、依頼にしていない照合を、確認の窓口に足す。
 *
 * 標準出力と標準エラーに出すのは、番号・件数・決まった語の判定値・エラーの種類
 * だけである (受け入れ条件 2)。提案の状態は変えない (受け入れ条件 5)。
 */

export const DEFAULT_LIMIT = 3;
/** これを過ぎたら、新しい審査を始めない (依頼を足す工程は続ける)。 */
export const DEFAULT_BUDGET_MS = 480_000;
/** 1 件の提案の、Codex の側の子プロセスの上限。 */
export const CODEX_STEP_TIMEOUT_MS = 300_000;
/** 照合の一覧を見る件数 (新しい順)。 */
export const RECONCILIATION_SCAN = 200;
/** ロックが、止まった実行の残りとみなされるまでの時間。 */
export const LOCK_STALE_MS = 20 * 60 * 1000;

export type StepStatus =
  '-' | 'recorded' | 'skipped' | 'deferred' | `failed(${string})`;

export interface CodexRunner {
  /** 1 件の提案について、Codex の側の審査を実行し、結果の語を返す。 */
  run(proposalId: string, timeoutMs: number): Promise<StepStatus>;
}

export interface FactoryJudgeIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  inbox?: InboxClient;
  codex?: CodexRunner;
  claude?: ClaudeCaller;
  lockPath?: string;
  /** ロックを取れたときに、外す関数を渡す (止められたときに外すため)。 */
  onLocked?: (release: () => void) => void;
  createRunId?: () => string;
}

// ---------------------------------------------------------------------------
// Codex の側 (既存の judge を子プロセスで呼ぶ。出力は読むだけで、外へ出さない)

function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/** judge の出力の 1 行から、決まった値だけを読む。 */
interface JudgeEvent {
  stage?: unknown;
  status?: unknown;
  finalVerdict?: unknown;
  error?: unknown;
}

/** Codex の側の失敗を、エラーの種類にする (メッセージそのものは出さない)。 */
export function codexErrorKind(message: unknown): string {
  const text = typeof message === 'string' ? message : '';
  if (/ENOENT/u.test(text)) return 'codex-missing';
  if (/timed out/iu.test(text)) return 'codex-timeout';
  if (/invalid structured output|non-JSON output/u.test(text)) {
    return 'invalid-output';
  }
  const api = /admin API (\d{3})/u.exec(text);
  if (api) return `admin-api-${api[1]!}`;
  if (/app-server exited|app-server was closed/u.test(text)) {
    return 'codex-exit';
  }
  return 'codex-failed';
}

/** judge の出力 (標準出力と標準エラーの JSON 行) から、結果の語を決める。 */
export function codexStatusFromOutput(
  lines: readonly string[],
  exitCode: number | null,
): StepStatus {
  const events: JudgeEvent[] = [];
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === 'object' && value !== null) {
        events.push(value as JudgeEvent);
      }
    } catch {
      // JSON でない行 (codex の標準エラーなど) は読まない。
    }
  }
  const failed = events.find((event) => event.status === 'failed');
  if (failed) return `failed(${codexErrorKind(failed.error)})`;
  const cx = events.find(
    (event) =>
      event.stage === 'cx01' &&
      (event.status === 'recorded' || event.status === 'already_recorded'),
  );
  if (cx) return 'recorded';
  const e6 = events.find(
    (event) =>
      event.stage === 'e6' &&
      (event.status === 'recorded' || event.status === 'already_recorded'),
  );
  if (e6 && e6.finalVerdict !== undefined && e6.finalVerdict !== 'pass') {
    return 'recorded';
  }
  if (exitCode !== 0) return 'failed(codex-exit)';
  if (events.some((event) => event.status === 'idle')) return 'skipped';
  return e6 ? 'failed(codex-incomplete)' : 'skipped';
}

export class ChildProcessCodexRunner implements CodexRunner {
  readonly #entry: string;
  readonly #node: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #children = new Set<ReturnType<typeof spawn>>();

  constructor(
    options: { entry?: string; node?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.#entry = options.entry ?? join(packageRoot(), 'dist', 'judge.js');
    this.#node = options.node ?? process.execPath;
    this.#env = options.env ?? process.env;
  }

  killAll(): void {
    for (const child of this.#children) child.kill('SIGTERM');
  }

  run(proposalId: string, timeoutMs: number): Promise<StepStatus> {
    return new Promise((resolvePromise) => {
      const child = spawn(
        this.#node,
        [this.#entry, '--proposal-id', proposalId, '--limit', '1'],
        // 既存の judge と同じ環境 (管理 API のトークンを含む)。codex app-server は
        // 既存の judge が、道具を外したスレッドで起動する。
        { env: this.#env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.#children.add(child);
      let output = '';
      let timedOut = false;
      const collect = (chunk: Buffer) => {
        // 提案の本文を含みうる。結果の語を決めるためにだけ読み、外へ出さない。
        if (output.length < 4 * 1024 * 1024) output += chunk.toString('utf8');
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.once('error', () => {
        clearTimeout(timer);
        this.#children.delete(child);
        resolvePromise('failed(codex-spawn)');
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        this.#children.delete(child);
        if (timedOut) {
          resolvePromise('failed(codex-timeout)');
          return;
        }
        resolvePromise(codexStatusFromOutput(output.split('\n'), code));
      });
    });
  }
}

// ---------------------------------------------------------------------------
// ロック

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** ロックを取る。取れなければ null。止まった実行の残りは取り除く。 */
export function acquireLock(
  path: string,
  now: () => number,
): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, `${String(process.pid)} ${String(now())}\n`);
      closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      let stale: boolean;
      try {
        const [pidText] = readFileSync(path, 'utf8').trim().split(' ');
        const pid = Number(pidText);
        stale =
          !Number.isSafeInteger(pid) ||
          pid <= 0 ||
          !processAlive(pid) ||
          now() - statSync(path).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      if (!stale) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

export function defaultLockPath(): string {
  return join(tmpdir(), 'daifugo-factory-judge.lock');
}

// ---------------------------------------------------------------------------
// 本体

const VALUE_OPTIONS = ['--inbox-dir', '--limit'];
const FLAGS = ['--skip-codex', '--skip-claude'];

function positiveInteger(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d{0,2}$/u.test(raw)) throw new FactoryError('usage-limit');
  return Number(raw);
}

/** 出力に出す提案の番号。決まった形でなければ伏せる。 */
export function safeProposalId(id: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/u.test(id) ? id : '?';
}

interface ProposalRow {
  proposalId: string;
  codex: StepStatus;
  claude: StepStatus;
  request: string;
}

/** 1 回分を実行し、終了コードを返す。 */
export async function runFactoryJudge(
  argv: readonly string[],
  io: FactoryJudgeIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  const startedAt = now();
  try {
    checkArguments(argv, VALUE_OPTIONS, FLAGS);
    const limit = positiveInteger(optionValue(argv, '--limit'), DEFAULT_LIMIT);
    const skipCodex = argv.includes('--skip-codex');
    const skipClaude = argv.includes('--skip-claude');
    const inboxDir = inboxDirFrom(argv, io.env);
    const budgetMs = Number(
      io.env.FACTORY_JUDGE_BUDGET_MS ?? DEFAULT_BUDGET_MS,
    );
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);
    const inbox = io.inbox ?? new InboxClient({ dir: inboxDir });
    const release = acquireLock(io.lockPath ?? defaultLockPath(), now);
    if (!release) {
      io.stdout('NONE\n');
      return 0;
    }
    io.onLocked?.(release);
    try {
      return await runLocked({
        io,
        admin,
        inbox,
        limit,
        skipCodex,
        skipClaude,
        deadline:
          startedAt +
          (Number.isFinite(budgetMs) && budgetMs > 0
            ? budgetMs
            : DEFAULT_BUDGET_MS),
        now,
      });
    } finally {
      release();
    }
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  }
}

async function runLocked(context: {
  io: FactoryJudgeIo;
  admin: FactoryAdminClient;
  inbox: InboxClient;
  limit: number;
  skipCodex: boolean;
  skipClaude: boolean;
  deadline: number;
  now: () => number;
}): Promise<number> {
  const { io, admin, inbox, limit, now } = context;

  // 1. 審査を待つ提案 (確定待ちの段階は、審査を待つものに数えない)。
  const codexIds = new Set(
    context.skipCodex
      ? []
      : (await admin.screening())
          .filter((item) => item.stage === 'e6' || item.stage === 'cx01')
          .map((item) => item.proposal.id),
  );
  const claudeItems = new Map<string, PendingSideJudgement>(
    context.skipClaude
      ? []
      : (await admin.claudePending(500)).map((item) => [
          item.proposal.id,
          item,
        ]),
  );
  // 提案の id は ULID なので、文字列の順が古い順。
  const selected = [...new Set([...codexIds, ...claudeItems.keys()])]
    .sort()
    .slice(0, limit);

  const rows = new Map<string, ProposalRow>();
  let codexRecorded = 0;
  let claudeRecorded = 0;
  let failed = 0;
  const codex = io.codex ?? new ChildProcessCodexRunner({ env: io.env });
  const claude = io.claude ?? new ClaudeCliCaller({ env: io.env });
  const createRunId = io.createRunId ?? randomUUID;

  for (const proposalId of selected) {
    const row: ProposalRow = {
      proposalId,
      codex: '-',
      claude: '-',
      request: '-',
    };
    rows.set(proposalId, row);
    if (codexIds.has(proposalId)) {
      const remaining = context.deadline - now();
      if (remaining <= 0) row.codex = 'deferred';
      else {
        try {
          row.codex = await codex.run(
            proposalId,
            Math.min(CODEX_STEP_TIMEOUT_MS, remaining),
          );
        } catch (error) {
          row.codex = `failed(${errorKind(error)})`;
        }
      }
      if (row.codex === 'recorded') codexRecorded += 1;
      if (row.codex.startsWith('failed')) failed += 1;
    }
    const pending = claudeItems.get(proposalId);
    if (pending) {
      if (context.deadline - now() <= 0) row.claude = 'deferred';
      else {
        try {
          const judged = await judgeWithClaude(
            pending,
            claude,
            now,
            context.deadline,
          );
          const status = await admin.recordSide(proposalId, {
            ...judged.body,
            runId: createRunId(),
          });
          row.claude =
            status === 'recorded' || status === 'already_recorded'
              ? 'recorded'
              : `failed(record-${FactoryError.safeKind(status.replaceAll('_', '-'))})`;
        } catch (error) {
          row.claude = `failed(${errorKind(error)})`;
        }
      }
      if (row.claude === 'recorded') claudeRecorded += 1;
      if (row.claude.startsWith('failed')) failed += 1;
    }
  }

  // 2. 依頼にしていない、いまの照合を、窓口に足す。
  const scanned = await admin.reconciliations(RECONCILIATION_SCAN);
  // current を返さない古い版のサーバーでは、依頼にしてよいかを決められない。
  if (scanned.some((detail) => typeof detail.current !== 'boolean')) {
    throw new FactoryError('server-without-current');
  }
  const reconciliations = scanned
    .filter(
      (detail) =>
        detail.current === true && detail.proposal?.status === 'screening',
    )
    // 古い照合から依頼にする。
    .sort((a, b) => a.reconciliation.id - b.reconciliation.id);
  let requested = 0;
  if (reconciliations.length > 0) {
    let existing: Set<string> | null = null;
    let listError: string | null = null;
    try {
      existing = new Set(
        (await inbox.list())
          .filter((request) => request.status !== 'withdrawn')
          .map((request) => request.ref)
          .filter((ref): ref is string => typeof ref === 'string'),
      );
    } catch (error) {
      // 窓口を読めなければ、依頼を足さない (二度出さないことを優先する)。
      listError = errorKind(error);
    }
    for (const detail of reconciliations) {
      const ref = referenceFor(detail.reconciliation.id);
      if (existing?.has(ref)) continue;
      const proposalId = detail.reconciliation.proposalId;
      const row = rows.get(proposalId) ?? {
        proposalId,
        codex: '-' as const,
        claude: '-' as const,
        request: '-',
      };
      rows.set(proposalId, row);
      if (!existing) {
        row.request = `failed(${listError ?? 'inbox-list'})`;
        failed += 1;
        continue;
      }
      try {
        const plan = planJudgementRequest(detail);
        row.request = await inbox.add({
          kind: plan.kind,
          options: plan.options.map((option) => option.choice),
          ref,
          body: renderJudgementRequest(detail, plan),
        });
        existing.add(ref);
        requested += 1;
      } catch (error) {
        row.request = `failed(${errorKind(error)})`;
        failed += 1;
      }
    }
  }

  if (rows.size === 0) {
    io.stdout('NONE\n');
    return 0;
  }
  const lines = [
    `JUDGED codex=${String(codexRecorded)} claude=${String(claudeRecorded)} failed=${String(failed)}`,
    `REQUESTED ${String(requested)}`,
    ...[...rows.values()].map(
      (row) =>
        `${safeProposalId(row.proposalId)}\tcodex:${row.codex}\tclaude:${row.claude}\trequest:${row.request}`,
    ),
  ];
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}
