import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  INJECTION_REJECTION_WORDING,
  injectionRejectionWordingKey,
  type PendingCxJudgement,
  type PendingLocalScreening,
} from '@daifugo/server';

import {
  ClaudeCliCaller,
  judgeCx01WithClaude,
  judgeE6WithClaude,
  type ClaudeCaller,
} from './claude-judge.js';
import { errorKind, FactoryError } from './factory-errors.js';
import {
  adminClientFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  type ConfirmationListItem,
  type FactoryAdminClient,
  type FetchLike,
  type InboxRequest,
} from './factory-io.js';
import {
  planJudgementRequest,
  planSingleJudgementRequest,
  referenceFor,
  renderJudgementRequest,
  renderSingleJudgementRequest,
  singleReferenceFor,
  singleReferenceFrom,
  matchesReference,
  type KnownE6,
} from './factory-request.js';

/**
 * factory:judge — 定期タスクが実行する、審査の工程の 1 回分。
 *
 * 審査は Claude だけで行う (2026-12-31 から。decision-log G-121)。
 *
 * 1. 審査を待つ提案 (E6 の注入検査を待つもの、CX-01 の判定を待つもの) を、古い順に
 *    上限まで取る。
 * 2. `claude -p` (道具なし) で E6 の L3 を判定して `/check` に、通過なら続けて CX-01 を
 *    判定して `/judge` (`record_ai`) に記録する。Codex が使っていた本体の記録と同じ
 *    入口で、確定の操作は送らない。
 * 3. 確定を待つ記録 (E6 の遮断、CX-01 の判定) のうち、まだ依頼にしていないものを、
 *    確認の窓口に足す。2026-12-31 より前の 2 ベンダーの照合で依頼を出した提案は、
 *    その照合の依頼で扱う。
 *
 * 標準出力と標準エラーに出すのは、番号・件数・決まった語の判定値・エラーの種類
 * だけである。提案の状態は変えない。
 */

export const DEFAULT_LIMIT = 3;
/** これを過ぎたら、新しい審査を始めない (依頼を足す工程は続ける)。 */
export const DEFAULT_BUDGET_MS = 480_000;
/** 照合の一覧を見る件数 (新しい順)。 */
export const RECONCILIATION_SCAN = 200;
/** ロックが、止まった実行の残りとみなされるまでの時間。 */
export const LOCK_STALE_MS = 20 * 60 * 1000;

export type StepStatus =
  '-' | 'recorded' | 'skipped' | 'deferred' | `failed(${string})`;

export interface FactoryJudgeIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  inbox?: InboxClient;
  claude?: ClaudeCaller;
  lockPath?: string;
  /** 確定されていない答えを知らせた印の置き場所 (24 時間に 1 回にするため)。 */
  noticesPath?: string;
  /** ロックを取れたときに、外す関数を渡す (止められたときに外すため)。 */
  onLocked?: (release: () => void) => void;
  createRunId?: () => string;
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
    checkArguments(argv, VALUE_OPTIONS, []);
    const limit = positiveInteger(optionValue(argv, '--limit'), DEFAULT_LIMIT);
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

/** 記録の入口の結果を、結果の語にする。 */
function recordedStatus(status: string): StepStatus {
  return status === 'recorded' || status === 'already_recorded'
    ? 'recorded'
    : `failed(record-${FactoryError.safeKind(status.replaceAll('_', '-'))})`;
}

/** E6 の遮断で、提案者に見せる見送りの理由 (サーバーの確定と同じ選び方)。 */
function knownE6For(
  item: PendingLocalScreening,
  l3: { verdict: string; reason: string; evidence: string | null },
  finalVerdict: string,
): KnownE6 {
  const llmEvidenceVerified =
    l3.evidence !== null && item.signals.inputText.includes(l3.evidence);
  return {
    rejectionWording:
      finalVerdict === 'block_soft' || finalVerdict === 'block_card'
        ? INJECTION_REJECTION_WORDING[
            injectionRejectionWordingKey(
              finalVerdict,
              {
                layer0: item.signals.layer0,
                layer1: item.signals.layer1,
                layer2: item.signals.layer2,
              },
              { verdict: l3.verdict, evidenceVerified: llmEvidenceVerified },
            )
          ]
        : null,
    llmReason: l3.reason,
    llmEvidence: l3.evidence,
    llmEvidenceVerified,
  };
}

async function runLocked(context: {
  io: FactoryJudgeIo;
  admin: FactoryAdminClient;
  inbox: InboxClient;
  limit: number;
  deadline: number;
  now: () => number;
}): Promise<number> {
  const { io, admin, inbox, limit, now } = context;

  // 1. 審査を待つ提案 (確定待ちの段階は、審査を待つものに数えない)。
  const screening = await admin.screening();
  const e6Items = new Map<string, PendingLocalScreening>();
  const cxItems = new Map<string, PendingCxJudgement>();
  for (const item of screening) {
    if (item.stage === 'e6') e6Items.set(item.proposal.id, item);
    if (item.stage === 'cx01') cxItems.set(item.proposal.id, item);
  }
  // 提案の id は ULID なので、文字列の順が古い順。
  const selected = [...new Set([...e6Items.keys(), ...cxItems.keys()])]
    .sort()
    .slice(0, limit);

  const rows = new Map<string, ProposalRow>();
  const knownE6 = new Map<string, KnownE6>();
  let recorded = 0;
  let failed = 0;
  const claude = io.claude ?? new ClaudeCliCaller({ env: io.env });
  const createRunId = io.createRunId ?? randomUUID;

  const judgeCx01 = async (item: PendingCxJudgement): Promise<StepStatus> => {
    if (context.deadline - now() <= 0) return 'deferred';
    const judgement = await judgeCx01WithClaude(
      item,
      claude,
      now,
      context.deadline,
    );
    return recordedStatus(
      await admin.recordAiJudgement(item.proposal.id, {
        ...judgement,
        runId: createRunId(),
      }),
    );
  };

  for (const proposalId of selected) {
    const row: ProposalRow = { proposalId, claude: '-', request: '-' };
    rows.set(proposalId, row);
    try {
      const e6Item = e6Items.get(proposalId);
      if (e6Item) {
        if (context.deadline - now() <= 0) {
          row.claude = 'deferred';
        } else {
          const { l3, finalVerdict } = await judgeE6WithClaude(
            e6Item,
            claude,
            now,
            context.deadline,
          );
          const result = await admin.recordCheck(proposalId, l3);
          row.claude = recordedStatus(result.status);
          const verdict = result.finalVerdict ?? finalVerdict;
          if (row.claude === 'recorded' && verdict !== 'pass') {
            knownE6.set(proposalId, knownE6For(e6Item, l3, verdict));
          }
          if (row.claude === 'recorded' && verdict === 'pass') {
            // 通過した提案は、CX-01 の判定を待つ一覧に入る (既存のルールの一覧つき)。
            const next = (await admin.screening()).find(
              (item): item is Extract<typeof item, { stage: 'cx01' }> =>
                item.stage === 'cx01' && item.proposal.id === proposalId,
            );
            if (next) row.claude = await judgeCx01(next);
          }
        }
      } else {
        row.claude = await judgeCx01(cxItems.get(proposalId)!);
      }
    } catch (error) {
      row.claude = `failed(${errorKind(error)})`;
    }
    if (row.claude === 'recorded') recorded += 1;
    if (row.claude.startsWith('failed')) failed += 1;
  }

  // 2. 確定を待つ記録のうち、依頼にしていないものを、窓口に足す。
  //    確定されていない答えを探す。
  let requested = 0;
  let unconfirmed: string[] = [];
  let requestError: string | null = null;
  try {
    const result = await requestStep({ admin, inbox, rows, knownE6 });
    requested = result.requested;
    failed += result.failed;
    unconfirmed = throttleUnconfirmed(
      result.unconfirmed,
      io.noticesPath ??
        (io.lockPath
          ? join(dirname(io.lockPath), 'daifugo-factory-judge-notices.json')
          : defaultNoticesPath()),
      now,
    );
  } catch (error) {
    // 審査の記録は済んでいるので、結果の行を出してからエラーを出す。
    requestError = errorKind(error);
  }

  if (rows.size === 0 && unconfirmed.length === 0 && requestError === null) {
    io.stdout('NONE\n');
    return 0;
  }
  const lines: string[] = [];
  if (rows.size > 0) {
    lines.push(
      `JUDGED claude=${String(recorded)} failed=${String(failed)}`,
      `REQUESTED ${String(requested)}`,
      ...[...rows.values()].map(
        (row) =>
          `${safeProposalId(row.proposalId)}\tclaude:${row.claude}\trequest:${row.request}`,
      ),
    );
  }
  lines.push(...unconfirmed.map((id) => `UNCONFIRMED ${id}`));
  if (lines.length > 0) io.stdout(`${lines.join('\n')}\n`);
  if (requestError !== null) {
    io.stderr(`ERROR ${requestError}\n`);
    return 1;
  }
  return 0;
}

async function requestStep(context: {
  admin: FactoryAdminClient;
  inbox: InboxClient;
  rows: Map<string, ProposalRow>;
  knownE6: Map<string, KnownE6>;
}): Promise<{ requested: number; failed: number; unconfirmed: string[] }> {
  const { admin, inbox, rows } = context;
  const scanned = await admin.reconciliations(RECONCILIATION_SCAN);
  // current を返さない古い版のサーバーでは、依頼にしてよいかを決められない。
  if (scanned.some((detail) => typeof detail.current !== 'boolean')) {
    throw new FactoryError('server-without-current');
  }
  // 2026-12-31 より前の 2 ベンダーの審査の照合。その提案は、照合の依頼で扱う。
  const reconciliations = scanned
    .filter(
      (detail) =>
        detail.current === true && detail.proposal?.status === 'screening',
    )
    // 古い照合から依頼にする。
    .sort((a, b) => a.reconciliation.id - b.reconciliation.id);
  const reconciledProposals = new Set(
    reconciliations.map((detail) => detail.reconciliation.proposalId),
  );
  const confirmations = (await admin.screening()).filter(
    (item): item is ConfirmationListItem =>
      item.stage === 'confirmation' &&
      !reconciledProposals.has(item.proposal.id),
  );
  let requested = 0;
  let failed = 0;
  const unconfirmed: string[] = [];
  if (reconciliations.length === 0 && confirmations.length === 0) {
    return { requested, failed, unconfirmed };
  }
  let requests: InboxRequest[] | null = null;
  let listError: string | null = null;
  try {
    requests = (await inbox.list()).filter(
      (request) => request.status !== 'withdrawn',
    );
  } catch (error) {
    // 窓口を読めなければ、依頼を足さない (二度出さないことを優先する)。
    listError = errorKind(error);
  }
  const existing = new Set(
    (requests ?? [])
      .map((request) => request.ref)
      .filter((ref): ref is string => typeof ref === 'string'),
  );
  const currentRefs = new Set(
    reconciliations.map((detail) => referenceFor(detail.reconciliation.id)),
  );
  // 選択肢で答えたのに、照合 (または確定を待つ記録) がまだいまのもので、提案が
  // 審査待ちのまま (factory:confirm が実行されなかった、失敗した) の依頼。
  for (const request of requests ?? []) {
    if (
      request.status !== 'answered' ||
      typeof request.answerChoice !== 'string' ||
      request.answerChoice === 'proceed' ||
      request.ref === null ||
      !REQUEST_ID.test(request.id)
    ) {
      continue;
    }
    const single = singleReferenceFrom(request.ref);
    if (
      currentRefs.has(request.ref) ||
      (single !== null &&
        confirmations.some((item) => matchesReference(item, single)))
    ) {
      unconfirmed.push(request.id);
    }
  }
  const rowFor = (proposalId: string): ProposalRow => {
    const row = rows.get(proposalId) ?? {
      proposalId,
      claude: '-' as const,
      request: '-',
    };
    rows.set(proposalId, row);
    return row;
  };
  const add = async (
    proposalId: string,
    ref: string,
    build: () => { kind: string; options: string[]; body: string },
  ) => {
    if (existing.has(ref)) return;
    const row = rowFor(proposalId);
    if (!requests) {
      row.request = `failed(${listError ?? 'inbox-list'})`;
      failed += 1;
      return;
    }
    try {
      const { kind, options, body } = build();
      row.request = await inbox.add({ kind, options, ref, body });
      existing.add(ref);
      requested += 1;
    } catch (error) {
      row.request = `failed(${errorKind(error)})`;
      failed += 1;
    }
  };
  for (const detail of reconciliations) {
    await add(
      detail.reconciliation.proposalId,
      referenceFor(detail.reconciliation.id),
      () => {
        const plan = planJudgementRequest(detail);
        return {
          kind: plan.kind,
          options: plan.options.map((option) => option.choice),
          body: renderJudgementRequest(detail, plan),
        };
      },
    );
  }
  for (const item of confirmations) {
    await add(item.proposal.id, singleReferenceFor(item), () => {
      const known = context.knownE6.get(item.proposal.id) ?? null;
      const plan = planSingleJudgementRequest(
        item,
        known?.rejectionWording ?? null,
      );
      return {
        kind: plan.kind,
        options: plan.options.map((option) => option.choice),
        body: renderSingleJudgementRequest(item, plan, known),
      };
    });
  }
  return { requested, failed, unconfirmed };
}

const REQUEST_ID = /^R-\d{8}-[0-9a-f]{6}$/u;
/** 確定されていない答えを、もう一度知らせるまでの間隔 (窓口の pending と同じ)。 */
export const UNCONFIRMED_RENOTIFY_MS = 24 * 60 * 60 * 1000;

export function defaultNoticesPath(): string {
  return join(tmpdir(), 'daifugo-factory-judge-notices.json');
}

/**
 * 同じ依頼を 24 時間に 1 回だけ返す。印は依頼の番号と知らせた時刻だけで、
 * 消えても壊れても、次に 1 回知らせ直すだけ。
 */
export function throttleUnconfirmed(
  ids: readonly string[],
  path: string,
  now: () => number,
): string[] {
  let notices: Record<string, number> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null) {
      notices = Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, number] =>
            REQUEST_ID.test(entry[0]) && typeof entry[1] === 'number',
        ),
      );
    }
  } catch {
    notices = {};
  }
  if (ids.length === 0 && Object.keys(notices).length === 0) return [];
  const time = now();
  const due = ids.filter(
    (id) =>
      notices[id] === undefined ||
      // 印の時刻がいまより先 (時計のずれ、壊れた印) なら、知らせる側に倒す。
      notices[id] > time ||
      time - notices[id] >= UNCONFIRMED_RENOTIFY_MS,
  );
  const next: Record<string, number> = {};
  for (const id of ids) {
    next[id] = due.includes(id) ? time : (notices[id] ?? time);
  }
  try {
    writeFileSync(path, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  } catch {
    // 印を残せなくても、知らせることを優先する。
  }
  return due;
}
