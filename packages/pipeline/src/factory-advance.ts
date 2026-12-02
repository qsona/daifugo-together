import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { errorKind, FactoryError } from './factory-errors.js';
import {
  deployRunAfter,
  fetchMainAndRelease,
  recentWorkflowRuns,
  hasVersionRecord,
  isAncestor,
  revParse,
  runsVerdict,
  viewPr,
  workflowRuns,
  type GitHubReader,
  type WorkflowRun,
} from './factory-github.js';
import {
  adminClientFromEnv,
  adminSettingsFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  repositoryRoot,
  type FactoryAdminClient,
  type FetchLike,
  type ListedJob,
} from './factory-io.js';
import { acquireLock } from './factory-judge.js';
import { pullRequestUrl, ruleNumber } from './factory-packet.js';
import { repositoryUrlFrom } from './factory-packets.js';
import {
  HttpPipelineJobPort,
  HttpRuleReleasePort,
  type RuleReleasePort,
} from './implementation-api.js';
import {
  deployMergedImplementation,
  recordMergedImplementation,
  releaseDeployedRule,
  verifyGitHubPublisher,
} from './implementation-cli-workflow.js';
import type { PipelineJobPort } from './implementation-driver.js';
import { SpawnProcessPort, type ProcessPort } from './process.js';

/**
 * factory:advance — 定期タスクが実行する。マージされたルールの PR を、記録・出荷・
 * 公開まで、1 歩ずつ進める (受け入れ条件 6〜9)。
 *
 * 次の 1 歩は、GitHub とサーバーの状態だけから決める。確認の窓口の依頼や答えは
 * 読まない (窓口の道具を、読み取りのコマンドでは呼ばない)。窓口へは、止まったときの
 * 知らせを `add --once` で書くだけ (同じ出来事の印があれば、道具が何も書かない)。
 *
 * - 「PR を開いた」ジョブ: PR がマージ済みなら、マージを記録する (implement:merged と
 *   同じ recordMergedImplementation)。マージされずに閉じられていたら知らせる。
 * - 「マージ済み」で、マージのコミットがまだ release にないジョブ: いまの origin/main が
 *   マージのコミットを含み、版の記録 (rule-bundles.json) があり、そのコミットの main の
 *   CI が成功していれば、そのコミットを release に出す (implement:deploy と同じ
 *   deployMergedImplementation。fast-forward でなければ push しない)。CI が失敗なら知らせる。
 * - 「マージ済み」で、マージのコミットが release にあるジョブ: 公開の検査を 1 回だけ行い
 *   (implement:release と同じ releaseDeployedRule。待たない)、本番が新しい版で動いて
 *   いれば公開する。release の CI の失敗、デプロイの失敗、検査の不一致は知らせる。
 *
 * 1 回の実行で、進められるところまで進めて終わる (待ち続けない)。2 つの実行が
 * 重ならないように、ロックを取る。
 */

export interface FactoryAdvanceIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  jobs?: Pick<PipelineJobPort, 'resume' | 'update'>;
  rules?: RuleReleasePort;
  /** 止まったときの知らせを書くだけに使う (読み取りは呼ばない)。 */
  notices?: Pick<InboxClient, 'addOnce'>;
  process?: ProcessPort;
  cwd?: string;
  lockPath?: string;
  onLocked?: (release: () => void) => void;
  wait?: (delayMs: number) => Promise<void>;
}

const VALUE_OPTIONS = ['--inbox-dir'];
const FLAGS = ['--skip-record', '--skip-deploy', '--skip-enable'];

/** recordMergedImplementation が、記録を断るときの決まった文。 */
const MERGE_RECORD_REFUSALS = new Set([
  'PR has not been merged with a verifiable merge commit',
  'merged PR head does not match the reviewed job head',
  'recorded merge commit does not match GitHub',
]);

/** 成功したデプロイの実行が始まってから、この時間がたっても公開できなければ知らせる。 */
export const RELEASE_NOT_LIVE_AFTER_MS = 20 * 60 * 1000;

export function defaultAdvanceLockPath(): string {
  return join(tmpdir(), 'daifugo-factory-advance.lock');
}

/** 止まったときの知らせの出来事 (ref の前半。決まった語だけ)。 */
export type StopEvent =
  | 'pr-closed'
  | 'merge-record-failed'
  | 'version-record-missing'
  | 'main-ci-failed'
  | 'deploy-blocked'
  | 'release-ci-failed'
  | 'deploy-failed'
  | 'release-check-failed'
  | 'release-not-live';

interface Row {
  job: ListedJob;
  result: string;
}

interface Context {
  io: FactoryAdvanceIo;
  jobs: Pick<PipelineJobPort, 'resume' | 'update'>;
  rules: RuleReleasePort;
  notices: Pick<InboxClient, 'addOnce'>;
  reader: GitHubReader;
  repositoryUrl: string;
  skip: { record: boolean; deploy: boolean; enable: boolean };
  now: () => number;
  rows: Row[];
  counts: {
    recorded: number;
    deployed: number;
    released: number;
    notified: number;
    failed: number;
  };
  publisherChecked: boolean;
}

export async function runFactoryAdvance(
  argv: readonly string[],
  io: FactoryAdvanceIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  try {
    checkArguments(argv, VALUE_OPTIONS, FLAGS);
    const repositoryUrl = repositoryUrlFrom(io.env);
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);
    const settings = io.jobs && io.rules ? null : adminSettingsFromEnv(io.env);
    const fetchOption = io.fetch
      ? { fetch: io.fetch as unknown as typeof fetch }
      : {};
    const jobs =
      io.jobs ?? new HttpPipelineJobPort({ ...settings!, ...fetchOption });
    const rules =
      io.rules ?? new HttpRuleReleasePort({ ...settings!, ...fetchOption });
    const notices =
      io.notices ??
      new InboxClient({
        dir: inboxDirFrom(argv, io.env),
        requestedBy: 'factory-advance',
      });
    const release = acquireLock(io.lockPath ?? defaultAdvanceLockPath(), now);
    if (!release) {
      io.stdout('NONE\n');
      return 0;
    }
    io.onLocked?.(release);
    try {
      const listed = await admin.jobs(['pr_open', 'merged']);
      const context: Context = {
        io,
        jobs,
        rules,
        notices,
        reader: {
          process: io.process ?? new SpawnProcessPort(),
          cwd: io.cwd ?? repositoryRoot(),
          ...(io.wait ? { wait: io.wait } : {}),
        },
        repositoryUrl,
        skip: {
          record: argv.includes('--skip-record'),
          deploy: argv.includes('--skip-deploy'),
          enable: argv.includes('--skip-enable'),
        },
        now,
        rows: [],
        counts: {
          recorded: 0,
          deployed: 0,
          released: 0,
          notified: 0,
          failed: 0,
        },
        publisherChecked: false,
      };
      for (const job of [...listed].sort((a, b) => a.id - b.id)) {
        try {
          await advanceJob(context, job);
        } catch (error) {
          context.counts.failed += 1;
          context.rows.push({ job, result: `failed(${errorKind(error)})` });
        }
      }
      if (context.rows.length === 0) {
        io.stdout('NONE\n');
        return 0;
      }
      const { counts } = context;
      io.stdout(
        [
          `ADVANCED recorded=${String(counts.recorded)} deployed=${String(counts.deployed)} released=${String(counts.released)} notified=${String(counts.notified)} failed=${String(counts.failed)}`,
          ...context.rows.map(
            (row) =>
              `job:${String(row.job.id)}\tpr:${row.job.prNumber === null ? '-' : String(row.job.prNumber)}\t${row.result}`,
          ),
        ].join('\n') + '\n',
      );
      return 0;
    } finally {
      release();
    }
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  }
}

async function ensurePublisher(context: Context): Promise<void> {
  if (context.publisherChecked) return;
  try {
    await verifyGitHubPublisher({
      process: context.reader.process,
      repositoryUrl: context.repositoryUrl,
      ...(context.io.env.RULE_PR_ALLOWED_AUTHORS
        ? { additionalAllowedAuthors: context.io.env.RULE_PR_ALLOWED_AUTHORS }
        : {}),
      cwd: context.reader.cwd,
    });
  } catch {
    throw new FactoryError('gh-login');
  }
  context.publisherChecked = true;
}

async function advanceJob(context: Context, listed: ListedJob): Promise<void> {
  let job = listed;
  if (job.phase === 'pr_open') {
    if (context.skip.record || job.prNumber === null || job.headSha === null) {
      return;
    }
    await ensurePublisher(context);
    const pr = await viewPr(context.reader, job.prNumber);
    if (pr.state === 'CLOSED') {
      await notify(
        context,
        job,
        'pr-closed',
        `${String(job.prNumber)}@${job.headSha}`,
      );
      return;
    }
    if (pr.state !== 'MERGED') return;
    try {
      const recorded = await recordMergedImplementation({
        jobs: context.jobs,
        process: context.reader.process,
        cwd: context.reader.cwd,
        jobId: job.id,
        ...(context.io.wait ? { wait: context.io.wait } : {}),
      });
      job = { ...job, ...recorded.job };
    } catch (error) {
      // マージした先頭コミットが、確かめたジョブの先頭コミットと違う、など
      // (既存の検査が決まった文で断ったもの)。通信などの失敗は、次の実行がやり直す。
      if (
        !MERGE_RECORD_REFUSALS.has(error instanceof Error ? error.message : '')
      ) {
        throw new FactoryError('merge-record');
      }
      await notify(
        context,
        job,
        'merge-record-failed',
        `${String(job.id)}@${job.headSha}`,
      );
      return;
    }
    context.counts.recorded += 1;
    context.rows.push({ job, result: 'merge:recorded' });
  }
  if (job.phase !== 'merged' || job.mergeSha === null) return;
  const mergeSha = job.mergeSha;
  await ensurePublisher(context);
  await fetchMainAndRelease(context.reader);
  const releaseSha = await revParse(
    context.reader,
    'refs/remotes/origin/release',
  );
  const inRelease = await isAncestor(context.reader, mergeSha, releaseSha);
  if (!inRelease) {
    if (!context.skip.deploy) await deployStep(context, job, mergeSha);
    return;
  }
  if (!context.skip.enable)
    await releaseStep(context, job, mergeSha, releaseSha);
}

/** マージのコミットが、まだ release にない。main の CI が成功していれば出す。 */
async function deployStep(
  context: Context,
  job: ListedJob,
  mergeSha: string,
): Promise<void> {
  const { reader } = context;
  const mainSha = await revParse(reader, 'refs/remotes/origin/main');
  if (!(await isAncestor(reader, mergeSha, mainSha))) {
    await notify(
      context,
      job,
      'deploy-blocked',
      `${String(job.id)}@${mergeSha}`,
    );
    return;
  }
  // 版の記録のコミット (rule-version-bump.yml) が、まだ main にない。
  if (!(await hasVersionRecord(reader, mainSha, job.ruleId))) {
    const bump = runsVerdict(
      await workflowRuns(reader, 'rule-version-bump.yml', mergeSha),
    );
    if (bump.state === 'failure') {
      await notify(context, job, 'version-record-missing', mergeSha, bump.run);
    }
    return;
  }
  const ci = runsVerdict(
    (await workflowRuns(reader, 'ci.yml', mainSha)).filter(
      (run) =>
        run.headBranch === 'main' &&
        (run.event === 'push' || run.event === 'workflow_dispatch'),
    ),
  );
  if (ci.state === 'failure') {
    await notify(context, job, 'main-ci-failed', mainSha, ci.run);
    return;
  }
  if (ci.state !== 'success') return;
  try {
    const deployed = await deployMergedImplementation({
      jobs: context.jobs,
      process: reader.process,
      cwd: reader.cwd,
      jobId: job.id,
      expectedMainSha: mainSha,
      ...(context.io.wait ? { wait: context.io.wait } : {}),
    });
    context.counts.deployed += 1;
    context.rows.push({
      job,
      result:
        deployed.status === 'deployed'
          ? `deploy:pushed@${mainSha.slice(0, 12)}`
          : `deploy:already@${mainSha.slice(0, 12)}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'origin/main moved after its CI was checked') return;
    if (
      message === 'merged commit is not on origin/main' ||
      message === 'origin/release cannot be fast-forwarded to origin/main'
    ) {
      await notify(
        context,
        job,
        'deploy-blocked',
        `${String(job.id)}@${mergeSha}`,
      );
      return;
    }
    // 取得・push の失敗 (通信など)。次の実行がやり直す。
    throw new FactoryError('release-push');
  }
}

/** マージのコミットが release にある。公開の検査を 1 回だけ行う。 */
async function releaseStep(
  context: Context,
  job: ListedJob,
  mergeSha: string,
  releaseSha: string,
): Promise<void> {
  let result: Awaited<ReturnType<typeof releaseDeployedRule>>;
  try {
    result = await releaseDeployedRule({
      jobs: context.jobs,
      rules: context.rules,
      jobId: job.id,
      maxWaitMs: 0,
      now: context.now,
    });
  } catch (error) {
    // 本番のルールが公開待ちでない、公開の操作が断られた (既存の検査が決まった文で
    // 断ったもの)。管理 API の失敗などは、次の実行がやり直す。
    const message = error instanceof Error ? error.message : '';
    if (
      !message.startsWith('deployed rule is not pending enable') &&
      !message.startsWith('rule enable failed')
    ) {
      throw new FactoryError('release-check');
    }
    await notify(
      context,
      job,
      'release-check-failed',
      `${String(job.id)}@${mergeSha}`,
    );
    return;
  }
  if (result.status === 'released' || result.status === 'already_released') {
    context.counts.released += 1;
    context.rows.push({
      job,
      result:
        result.status === 'released' ? 'release:enabled' : 'release:already',
    });
    return;
  }
  if (result.status !== 'pending') return;
  // まだ公開できない。release の CI とデプロイの結果を見て、止まっていれば知らせる。
  const { reader } = context;
  const ci = runsVerdict(
    (await workflowRuns(reader, 'ci.yml', releaseSha)).filter(
      (run) => run.headBranch === 'release' && run.event === 'push',
    ),
  );
  if (ci.state === 'failure') {
    await notify(context, job, 'release-ci-failed', releaseSha, ci.run);
    return;
  }
  if (ci.state !== 'success') return;
  // deploy.yml は workflow_run で起動し、その実行の headSha は起動した時点の main の
  // 先頭になる (release の先頭とは限らない)。release の CI の実行が終わったあとで
  // 最初に作られた実行で結ぶ。
  const deployRun = deployRunAfter(
    ci.run,
    await recentWorkflowRuns(reader, 'deploy.yml'),
  );
  if (!deployRun || deployRun.status !== 'completed') return;
  if (
    ['failure', 'cancelled', 'timed_out', 'startup_failure'].includes(
      deployRun.conclusion,
    )
  ) {
    await notify(context, job, 'deploy-failed', releaseSha, deployRun);
    return;
  }
  if (deployRun.conclusion !== 'success') return;
  const deploy = { run: deployRun };
  // 完了の時刻から数える (やり直した実行は createdAt が元のままのため。N-3)。
  const started = Date.parse(deploy.run.updatedAt);
  if (
    result.reason !== 'api_unavailable' &&
    Number.isFinite(started) &&
    context.now() - started >= RELEASE_NOT_LIVE_AFTER_MS
  ) {
    await notify(
      context,
      job,
      'release-not-live',
      `${String(job.id)}@${mergeSha}`,
      deploy.run,
    );
  }
}

// ---------------------------------------------------------------------------
// 止まったときの知らせ

const EVENT_TEXT: Record<
  StopEvent,
  { what: string; state: string; ask: string }
> = {
  'pr-closed': {
    what: 'ルールの PR が、マージされずに閉じられた。',
    state: 'ジョブは「PR を開いた」のまま。連鎖は、この PR を進めない。',
    ask: 'やり直すなら、実装のセッションで `implement:retry`(または `implement:fail`)を選ぶ。閉じたのが誤りなら、PR を開き直す。',
  },
  'merge-record-failed': {
    what: 'PR はマージされたが、マージの記録(implement:merged と同じ検査)に通らなかった。マージした先頭コミットが、確かめたジョブの先頭コミットと違う可能性がある。',
    state: 'ジョブは「PR を開いた」のまま。出荷と公開は進めない。',
    ask: '`gh pr view <番号> --json headRefOid,mergeCommit` と、ジョブの先頭コミットを見比べる。意図どおりなら、手で `implement:merged` を実行して原因を確かめる。',
  },
  'version-record-missing': {
    what: 'マージのあとの版の記録(rule-version-bump.yml)が失敗した。',
    state:
      'main に、このルールの版の記録(rule-bundles.json)がない。release には出していない。',
    ask: 'Actions の実行を見て、版の記録を直す(再実行するか、手で記録する)。記録が main に入れば、次の実行が出荷を続ける。',
  },
  'main-ci-failed': {
    what: 'main の CI が、版の記録まで含んだコミットで失敗した。',
    state: 'release には出していない(CI が成功していないコミットは出さない)。',
    ask: 'Actions の実行を見て、main を直す。直したコミットの CI が成功すれば、次の実行が出荷を続ける。',
  },
  'deploy-blocked': {
    what: 'release に出せない。マージのコミットが origin/main にない、または release を main まで fast-forward できない。',
    state: 'release には出していない。',
    ask: '`git log origin/main..origin/release` で、release にだけあるコミットがないかを確かめる。release を手で直したあと、次の実行が続ける。',
  },
  'release-ci-failed': {
    what: 'release の CI が失敗した。',
    state:
      'デプロイのワークフローは、release の CI が成功したときだけ動くので、本番は前の版のまま。ルールは公開していない。',
    ask: 'Actions の実行を見て、原因を直す。直したコミットを main から出し直すか、実行をやり直す。',
  },
  'deploy-failed': {
    what: 'release の CI は成功したが、本番へのデプロイ(deploy.yml)が失敗した。',
    state: '本番は前の版のまま。ルールは公開していない。',
    ask: 'Actions の実行のログを見る(2026-12-02 には、GitHub に登録した Fly のトークンの期限切れで失敗した)。原因を直してから、デプロイのワークフローをやり直す。本番で新しい版が動けば、次の実行が公開する。',
  },
  'release-check-failed': {
    what: '公開の検査(implement:release と同じ)で、本番のルールが「公開待ち」の状態でない、または公開の操作が断られた。',
    state: 'ルールは公開していない。',
    ask: '`implement:release-status` で状態を確かめる。手で公開の状態を変えたなら、意図どおりかを確かめる。',
  },
  'release-not-live': {
    what: 'デプロイは成功したが、その実行の完了から 20 分たっても、本番のルールの記録(PR の番号、マージのコミット、bundle の hash)がジョブと一致しない。',
    state: 'ルールは公開していない(一致しないまま公開しない)。',
    ask: '`implement:release-status` で状態を確かめる。本番が別のコミットで動いていないか、起動時の登録が失敗していないかを見る。',
  },
};

const EVENT_HEADLINES: Record<StopEvent, string> = {
  'pr-closed': 'PR が閉じられた',
  'merge-record-failed': 'マージの記録に失敗',
  'version-record-missing': '版の記録に失敗',
  'main-ci-failed': 'main の CI が失敗',
  'deploy-blocked': 'release に出せない',
  'release-ci-failed': 'release の CI が失敗',
  'deploy-failed': 'デプロイが失敗',
  'release-check-failed': '公開の検査に不一致',
  'release-not-live': '本番が新しい版にならない',
};

function runUrl(repositoryUrl: string, run: WorkflowRun): string {
  const base = repositoryUrl.replace(/\.git$/u, '');
  return `${base}/actions/runs/${String(run.id)}`;
}

export function renderStopNotice(input: {
  event: StopEvent;
  job: ListedJob;
  repositoryUrl: string;
  subject: string;
  run?: WorkflowRun;
}): string {
  const text = EVENT_TEXT[input.event];
  const { job } = input;
  const pr =
    job.prNumber === null
      ? null
      : pullRequestUrl(input.repositoryUrl, job.prNumber);
  return [
    `# 連鎖が止まった: ${EVENT_HEADLINES[input.event]}(${ruleNumber(job.ruleId)}、ジョブ ${String(job.id)})`,
    '',
    '## 何が起きたか',
    '',
    text.what,
    '',
    `- 出来事: \`${input.event}\`(同じ出来事は 1 回だけ届く)`,
    `- 対象: \`${input.subject}\``,
    ...(input.run
      ? [
          `- Actions の実行: ${runUrl(input.repositoryUrl, input.run)}(結果: ${/^[a-z_]{1,30}$/u.test(input.run.conclusion) ? input.run.conclusion : '不明'})`,
        ]
      : []),
    `- ルールの PR: ${pr ?? '-'}`,
    '',
    '## いまの状態',
    '',
    `- ジョブ ${String(job.id)}: ${job.phase}${job.mergeSha ? `(マージのコミット \`${job.mergeSha}\`)` : ''}`,
    `- ${text.state}`,
    '',
    '## 開発者にしてほしいこと',
    '',
    text.ask,
    '',
    '直したあとは、何もしなくてよい。定期タスク(`factory:advance`)が、GitHub とサーバーの状態を見て続きを進める。この依頼には、答えなくても、文章で答えてもよい(答えは連鎖の進み方に使わない)。',
    '',
  ].join('\n');
}

async function notify(
  context: Context,
  job: ListedJob,
  event: StopEvent,
  subject: string,
  run?: WorkflowRun,
): Promise<void> {
  const ref = `${event}:${subject}`;
  try {
    const added = await context.notices.addOnce({
      kind: 'human-task',
      options: [],
      ref,
      body: renderStopNotice({
        event,
        job,
        repositoryUrl: context.repositoryUrl,
        subject,
        ...(run ? { run } : {}),
      }),
    });
    if (added.existed) return;
    context.counts.notified += 1;
    context.rows.push({ job, result: `notified(${event}):${added.id}` });
  } catch (error) {
    context.counts.failed += 1;
    context.rows.push({ job, result: `failed(notice-${errorKind(error)})` });
  }
}
