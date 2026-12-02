import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import type {
  QueuedImplementation,
  ReconciliationDetail,
} from '@daifugo/server';

import { ClaudeCliCaller, type ClaudeCaller } from './claude-judge.js';
import {
  WorkspaceRuleClassifier,
  type RuleClassifier,
} from './factory-classify.js';
import { errorKind, FactoryError } from './factory-errors.js';
import {
  commitsBetween,
  fetchMainAndRelease,
  prChecks,
  prDiff,
  revParse,
  summarizeChecks,
  viewPr,
  type GitHubReader,
} from './factory-github.js';
import {
  adminClientFromEnv,
  adminSettingsFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  repositoryRoot,
  type FactoryAdminClient,
  type FetchLike,
  type InboxRequest,
  type ListedJob,
} from './factory-io.js';
import { acquireLock, throttleUnconfirmed } from './factory-judge.js';
import {
  MERGE_CHOICE,
  packetOptions,
  packetReference,
  packetReferenceFrom,
  renderRulePrPacket,
  RULE_PR_KIND,
  type ClassificationOutcome,
  type PacketInput,
} from './factory-packet.js';
import {
  recordedLessons,
  reviewRulePr,
  type PrReviewResult,
} from './factory-pr-review.js';
import { HttpPipelineJobPort } from './implementation-api.js';
import type { PipelineJobPort } from './implementation-driver.js';
import { SpawnProcessPort, type ProcessPort } from './process.js';

/**
 * factory:packets — 定期タスクが実行する。ルールの PR の承認パケットを、確認の
 * 窓口に足す (受け入れ条件 1〜4)。
 *
 * 1. サーバーから「PR を開いた」「マージ済み」のジョブを取る。
 * 2. 窓口の `rule-pr` の依頼のうち、PR の先頭コミットが変わったもの、PR がもう
 *    開いていないものを取り下げる (答えていないものだけ)。
 * 3. 「PR を開いた」ジョブで、PR の先頭コミットがジョブの記録と同じで、検査が
 *    すべて終わり、同じ ref (`pr:<番号>@<先頭コミット>`) の依頼がまだないものに
 *    ついて、材料を集めて依頼を 1 件足す。
 *
 * 出力は、番号・件数・決まった語だけ (受け入れ条件 4)。PR の題や本文、提案の文章、
 * モデルの文章、検査のログは出さない。
 */

export const DEFAULT_PACKET_LIMIT = 1;
export const DEFAULT_PACKET_BUDGET_MS = 540_000;
export const CLASSIFY_TIMEOUT_MS = 300_000;
export const REVIEW_TIMEOUT_MS = 180_000;

export interface FactoryPacketsIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  jobs?: Pick<PipelineJobPort, 'resume'>;
  inbox?: InboxClient;
  process?: ProcessPort;
  cwd?: string;
  claude?: ClaudeCaller;
  classifier?: RuleClassifier;
  lessonsDir?: string;
  lockPath?: string;
  /** マージされていない `merge` の答えを知らせた印 (24 時間に 1 回にするため)。 */
  noticesPath?: string;
  onLocked?: (release: () => void) => void;
  wait?: (delayMs: number) => Promise<void>;
}

const VALUE_OPTIONS = ['--inbox-dir', '--limit'];
const FLAGS = ['--skip-review'];

export function defaultPacketsLockPath(): string {
  return join(tmpdir(), 'daifugo-factory-packets.lock');
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d{0,1}$/u.test(raw)) throw new FactoryError('usage-limit');
  return Number(raw);
}

/**
 * RULE_REPOSITORY_URL を、`https://github.com/<持ち主>/<リポジトリ>` の形にそろえる。
 * 既存の implement:* と同じく、SSH の形 (`git@github.com:<持ち主>/<リポジトリ>.git`) も受け付ける。
 */
export function repositoryUrlFrom(env: NodeJS.ProcessEnv): string {
  const value = env.RULE_REPOSITORY_URL?.trim() ?? '';
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/u.exec(
      value,
    );
  if (!match) throw new FactoryError('config-repository-url');
  return `https://github.com/${match[1]!}/${match[2]!}`;
}

type Row = { jobId: number; prNumber: number; result: string };

export async function runFactoryPackets(
  argv: readonly string[],
  io: FactoryPacketsIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  const startedAt = now();
  try {
    checkArguments(argv, VALUE_OPTIONS, FLAGS);
    const limit = positiveInteger(
      optionValue(argv, '--limit'),
      DEFAULT_PACKET_LIMIT,
    );
    const inboxDir = inboxDirFrom(argv, io.env);
    const repositoryUrl = repositoryUrlFrom(io.env);
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);
    const jobs =
      io.jobs ??
      new HttpPipelineJobPort({
        ...adminSettingsFromEnv(io.env),
        ...(io.fetch ? { fetch: io.fetch as unknown as typeof fetch } : {}),
      });
    const inbox =
      io.inbox ??
      new InboxClient({ dir: inboxDir, requestedBy: 'factory-packets' });
    const release = acquireLock(io.lockPath ?? defaultPacketsLockPath(), now);
    if (!release) {
      io.stdout('NONE\n');
      return 0;
    }
    io.onLocked?.(release);
    try {
      return await runLocked({
        io,
        admin,
        jobs,
        inbox,
        limit,
        repositoryUrl,
        skipReview: argv.includes('--skip-review'),
        // 区分は、引数ではなく環境変数 (.env.local) で入れる。「常に許可」の前方
        // 一致のあとに足せる引数は、何かを止めるものだけにするため (N-1)。
        classify: io.env.FACTORY_CLASSIFY === '1',
        deadline: startedAt + DEFAULT_PACKET_BUDGET_MS,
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
  io: FactoryPacketsIo;
  admin: FactoryAdminClient;
  jobs: Pick<PipelineJobPort, 'resume'>;
  inbox: InboxClient;
  limit: number;
  repositoryUrl: string;
  skipReview: boolean;
  classify: boolean;
  deadline: number;
  now: () => number;
}): Promise<number> {
  const { io, admin, inbox, now } = context;
  const active = await admin.jobs(['pr_open', 'merged']);
  const requests = (await inbox.list()).filter(
    (request) => request.kind === RULE_PR_KIND,
  );
  const rows: Row[] = [];
  let withdrawn = 0;
  let requested = 0;
  let failed = 0;
  const reader: GitHubReader = {
    process: io.process ?? new SpawnProcessPort(),
    cwd: io.cwd ?? repositoryRoot(),
    ...(io.wait ? { wait: io.wait } : {}),
  };
  const openJobs = active.filter(
    (job) =>
      job.phase === 'pr_open' && job.prNumber !== null && job.headSha !== null,
  );
  const withdrawnIds = new Set<string>();
  const withdraw = async (request: InboxRequest, prNumber: number) => {
    try {
      await inbox.withdraw(request.id);
      withdrawnIds.add(request.id);
      withdrawn += 1;
      rows.push({ jobId: 0, prNumber, result: `withdrew:${request.id}` });
    } catch (error) {
      failed += 1;
      rows.push({ jobId: 0, prNumber, result: `failed(${errorKind(error)})` });
    }
  };

  // 1. 取り下げ (答えていない rule-pr の依頼だけ)。ジョブの一覧が空で返ったとき
  //    (誤った宛先、一時的な障害など) は、取り下げない。
  if (active.length > 0) {
    for (const request of requests) {
      if (request.status !== 'new' && request.status !== 'presented') continue;
      const target = packetReferenceFrom(request.ref);
      if (!target) continue;
      const job = openJobs.find(
        (candidate) =>
          candidate.prNumber === target.prNumber &&
          candidate.headSha === target.headSha,
      );
      // 先頭コミットが変わった、マージされた。
      if (!job) {
        await withdraw(request, target.prNumber);
        continue;
      }
      // PR がマージされずに閉じられた (M-1)。検査の結果が、依頼を出したときと
      // 変わった (H-5。依頼を出し直す)。
      try {
        const pr = await viewPr(reader, target.prNumber);
        if (pr.state === 'CLOSED') {
          await withdraw(request, target.prNumber);
          continue;
        }
        if (pr.state !== 'OPEN' || pr.headRefOid !== target.headSha) continue;
        const checks = summarizeChecks(await prChecks(reader, target.prNumber));
        if (checks.status === 'pending') continue;
        const offered = request.options.includes(MERGE_CHOICE);
        if (offered !== (checks.status === 'passed')) {
          await withdraw(request, target.prNumber);
        }
      } catch (error) {
        failed += 1;
        rows.push({
          jobId: job.id,
          prNumber: target.prNumber,
          result: `failed(${errorKind(error)})`,
        });
      }
    }
  }

  // 2. 新しい依頼。同じ ref の依頼が、取り下げていないものにあれば出さない。
  const existingRefs = new Set(
    requests
      .filter(
        (request) =>
          request.status !== 'withdrawn' && !withdrawnIds.has(request.id),
      )
      .map((request) => request.ref)
      .filter((ref) => ref !== null),
  );
  const candidates = openJobs
    .filter(
      (job) =>
        job.branch?.startsWith('rule/') === true &&
        !existingRefs.has(packetReference(job.prNumber!, job.headSha!)),
    )
    .sort((left, right) => left.id - right.id);
  let handled = 0;
  for (const job of candidates) {
    if (handled >= context.limit) break;
    if (context.deadline - now() <= 0) break;
    let result: string;
    try {
      result = await packetFor({ ...context, reader, job });
    } catch (error) {
      result = `failed(${errorKind(error)})`;
    }
    if (result === 'waiting') continue;
    // 失敗した候補は上限に数えず、後ろの PR に進む (I-2)。
    if (result.startsWith('failed')) failed += 1;
    else {
      requested += 1;
      handled += 1;
    }
    rows.push({ jobId: job.id, prNumber: job.prNumber!, result });
  }

  // 3. `merge` と答えたのに、PR がまだ同じ先頭コミットで開いたまま
  //    (factory:merge が実行されなかった、失敗した、NOOP だった) の依頼。
  //    同じ依頼は 24 時間に 1 回だけ出す (審査の工程の UNCONFIRMED と同じ)。
  const unmerged = throttleUnconfirmed(
    requests
      .filter((request) => {
        const target = packetReferenceFrom(request.ref);
        return (
          request.status === 'answered' &&
          request.answerChoice === MERGE_CHOICE &&
          target !== null &&
          openJobs.some(
            (job) =>
              job.prNumber === target.prNumber &&
              job.headSha === target.headSha,
          )
        );
      })
      .map((request) => request.id),
    io.noticesPath ??
      join(
        dirname(io.lockPath ?? defaultPacketsLockPath()),
        'daifugo-factory-packets-notices.json',
      ),
    now,
  );

  if (rows.length === 0 && unmerged.length === 0) {
    io.stdout('NONE\n');
    return 0;
  }
  const lines: string[] = [];
  if (rows.length > 0) {
    lines.push(
      `PACKETS requested=${String(requested)} withdrawn=${String(withdrawn)} failed=${String(failed)}`,
      ...rows.map(
        (row) =>
          `${row.jobId > 0 ? `job:${String(row.jobId)}` : 'job:-'}\tpr:${String(row.prNumber)}\t${row.result}`,
      ),
    );
  }
  lines.push(...unmerged.map((id) => `UNMERGED ${id}`));
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

/** 1 件の PR について、依頼を足す。待つなら 'waiting'、足したら 'request:<番号>'。 */
async function packetFor(context: {
  io: FactoryPacketsIo;
  admin: FactoryAdminClient;
  jobs: Pick<PipelineJobPort, 'resume'>;
  inbox: InboxClient;
  repositoryUrl: string;
  skipReview: boolean;
  classify: boolean;
  deadline: number;
  now: () => number;
  reader: GitHubReader;
  job: ListedJob;
}): Promise<string> {
  const { io, job, reader, now } = context;
  const prNumber = job.prNumber!;
  const headSha = job.headSha!;
  const pr = await viewPr(reader, prNumber);
  // 先頭コミットがジョブの記録と違う (修正の提出の途中) なら、次の実行で見る。
  if (
    pr.state !== 'OPEN' ||
    pr.headRefOid !== headSha ||
    pr.headRefName !== job.branch
  ) {
    return 'waiting';
  }
  const checks = summarizeChecks(await prChecks(reader, prNumber));
  if (checks.status === 'pending') return 'waiting';

  const item = await context.jobs.resume(job.id);
  if (!item || item.job.headSha !== headSha || item.job.phase !== 'pr_open') {
    return 'waiting';
  }

  const reconciliation = await latestReconciliation(
    context.admin,
    item.proposal.id,
  );

  // 区分: PR のコードをこの Mac で動かすので、既定では実行しない (H-1)。
  // FACTORY_CLASSIFY=1 のときだけ、検査がすべて通った PR で実行する。
  let classification: ClassificationOutcome;
  if (!context.classify) {
    classification = { status: 'skipped', reason: 'not-requested' };
  } else if (checks.status !== 'passed') {
    classification = { status: 'skipped', reason: 'checks-not-passed' };
  } else {
    const remaining = context.deadline - now() - REVIEW_TIMEOUT_MS;
    if (remaining <= 0) {
      classification = { status: 'failed', kind: 'budget-exceeded' };
    } else {
      try {
        const classifier =
          context.io.classifier ??
          new WorkspaceRuleClassifier({
            repositoryUrl: context.repositoryUrl,
            env: io.env,
          });
        classification = {
          status: 'classified',
          summary: await classifier.classify({
            ruleId: item.job.ruleId,
            headSha,
            timeoutMs: Math.min(CLASSIFY_TIMEOUT_MS, remaining),
          }),
        };
      } catch (error) {
        classification = { status: 'failed', kind: errorKind(error) };
      }
    }
  }

  const review = context.skipReview
    ? ({ status: 'skipped' } as const)
    : await reviewStep(context, item, prNumber);

  let shipping: PacketInput['shipping'];
  try {
    await fetchMainAndRelease(reader);
    shipping = await commitsBetween(
      reader,
      await revParse(reader, 'refs/remotes/origin/release'),
      await revParse(reader, 'refs/remotes/origin/main'),
    );
  } catch {
    shipping = null;
  }

  // 材料を集めているあいだに PR が変わっていたら、出さない (次の実行で見る)。
  const again = await viewPr(reader, prNumber);
  if (again.state !== 'OPEN' || again.headRefOid !== headSha) return 'waiting';

  const input: PacketInput = {
    item,
    pr,
    checks,
    repositoryUrl: context.repositoryUrl,
    reconciliation,
    classification,
    review,
    shipping,
    createdAt: now(),
  };
  const add = (body: string) =>
    context.inbox.add({
      kind: RULE_PR_KIND,
      options: packetOptions(checks),
      ref: packetReference(prNumber, headSha),
      body,
    });
  let id: string;
  try {
    id = await add(renderRulePrPacket(input));
  } catch {
    // 本文の上限などで足せなかった。AI のレビューを「載せられなかった」にして、
    // 1 回だけ出し直す (I-2)。
    id = await add(
      renderRulePrPacket({ ...input, review: { status: 'omitted' } }),
    );
  }
  return `request:${id}${checks.status === 'passed' ? '' : '(checks-failed)'}`;
}

async function reviewStep(
  context: {
    io: FactoryPacketsIo;
    reader: GitHubReader;
    deadline: number;
    now: () => number;
  },
  item: QueuedImplementation,
  prNumber: number,
): Promise<PrReviewResult> {
  const { io } = context;
  const remaining = context.deadline - context.now();
  if (remaining <= 0) return { status: 'failed', kind: 'budget-exceeded' };
  let diff: string;
  try {
    diff = await prDiff(context.reader, prNumber);
  } catch (error) {
    return { status: 'failed', kind: errorKind(error) };
  }
  if (diff.trim() === '') return { status: 'failed', kind: 'empty-diff' };
  const claude = io.claude ?? new ClaudeCliCaller({ env: io.env });
  return reviewRulePr(
    claude,
    {
      proposal: { name: item.proposal.name, body: item.proposal.body },
      spec: {
        name: item.spec.name,
        summary: item.spec.summary,
        hooks: item.spec.hooks,
        effects: item.spec.effects,
        engineFeatures: item.spec.engineFeatures ?? [],
        testPoints: item.spec.testPoints,
        notes: item.spec.notes,
      },
      messages: item.scaffoldMeta.messages,
      diff,
      lessons: await recordedLessons(
        io.lessonsDir ?? join(repositoryRoot(), 'docs', 'lessons'),
      ),
    },
    Math.min(REVIEW_TIMEOUT_MS, remaining),
  );
}

/** 提案のいちばん新しい照合 (新しいほう 200 件の中から)。読めなければ null。 */
async function latestReconciliation(
  admin: FactoryAdminClient,
  proposalId: string,
): Promise<ReconciliationDetail | null> {
  try {
    const items = await admin.reconciliations(200);
    return (
      items
        .filter((detail) => detail.reconciliation.proposalId === proposalId)
        .sort((a, b) => b.reconciliation.id - a.reconciliation.id)[0] ?? null
    );
  } catch {
    return null;
  }
}

export type { InboxRequest };
