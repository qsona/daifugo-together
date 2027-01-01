import { errorKind, FactoryError } from './factory-errors.js';
import {
  prChecks,
  summarizeChecks,
  viewPr,
  type GitHubReader,
} from './factory-github.js';
import {
  adminClientFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  repositoryRoot,
  settleAnswer,
  type FactoryAdminClient,
  type FetchLike,
} from './factory-io.js';
import {
  MERGE_CHOICE,
  packetReferenceFrom,
  RULE_PR_KIND,
} from './factory-packet.js';
import { repositoryUrlFrom } from './factory-packets.js';
import {
  repositoryOwner,
  verifyGitHubPublisher,
} from './implementation-cli-workflow.js';
import { SpawnProcessPort, type ProcessPort } from './process.js';

/**
 * factory:merge — 開発者が確認の窓口で `merge` と答えたルールの PR を、マージする
 * (受け入れ条件 5)。窓口のセッションが、答えを記録したあとに 1 回実行する。
 * 「常に許可」にしない (許可の確認に応じることが、本人が答えたことの確認になる)。
 *
 * 依頼から読むのは、種類・状態・選んだ選択肢・ref (`pr:<番号>@<先頭コミット>`) だけ。
 * マージの対象は、ref の PR の番号で引いたサーバーのジョブと、GitHub の PR から決め、
 * 次をすべて確かめてからマージする。1 つでも違えば、何もせずに `NOOP <理由>`。
 *
 * - `--pr` の番号が、ref の PR の番号と同じ (許可の確認の画面に番号が出るように)
 * - 答えが `merge` である
 * - ジョブが「PR を開いた」で、ジョブの先頭コミット = ref の先頭コミット
 * - PR が開いていて、下書きでなく、先頭コミットが ref と同じ
 * - ブランチがジョブのブランチと同じで `rule/` で始まり、base が main で、fork でない
 * - PR の作成者が、許可の一覧 (リポジトリの持ち主と RULE_PR_ALLOWED_AUTHORS) にいる
 * - 検査がすべて成功している (必須の 4 つは 1 回ずつ成功、ほかに失敗・実行中がない)
 *
 * マージは、先頭コミットを指定して行う (`--match-head-commit`)。確かめたあとで PR が
 * 変わっていたら、GitHub の側で失敗する。
 */

export interface FactoryMergeIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  inbox?: InboxClient;
  process?: ProcessPort;
  cwd?: string;
  wait?: (delayMs: number) => Promise<void>;
}

const VALUE_OPTIONS = ['--request', '--pr', '--inbox-dir'];

/** 許可の一覧 (diff-guard と同じ: リポジトリの持ち主と RULE_PR_ALLOWED_AUTHORS)。 */
export function allowedAuthors(
  repositoryUrl: string,
  extra: string | undefined,
): Set<string> {
  const owner = repositoryOwner(repositoryUrl);
  return new Set(
    [owner ?? '', ...(extra ?? '').split(',')]
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

export async function runFactoryMerge(
  argv: readonly string[],
  io: FactoryMergeIo,
): Promise<number> {
  const noop = (reason: string) => {
    io.stdout(`NOOP ${reason}\n`);
    return 0;
  };
  try {
    checkArguments(argv, VALUE_OPTIONS, []);
    const requestId = optionValue(argv, '--request');
    if (!requestId) {
      io.stderr('ERROR usage-request\n');
      return 1;
    }
    // 許可の確認の画面に、マージする PR の番号が出るように、番号を必須にする。
    const prOption = optionValue(argv, '--pr');
    if (!prOption || !/^[1-9]\d{0,9}$/u.test(prOption)) {
      io.stderr('ERROR usage-pr\n');
      return 1;
    }
    const expectedPr = Number(prOption);
    const repositoryUrl = repositoryUrlFrom(io.env);
    const inbox =
      io.inbox ?? new InboxClient({ dir: inboxDirFrom(argv, io.env) });
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);

    // 1. 依頼 (種類・状態・答え・ref だけを読む。本文は読まない)。
    const request = await inbox.show(requestId);
    if (request.kind !== RULE_PR_KIND) return noop('not-a-rule-pr-request');
    const target = packetReferenceFrom(request.ref);
    if (!target) return noop('no-reference');
    if (target.prNumber !== expectedPr) return noop('pr-mismatch');
    if (request.status !== 'answered') return noop('not-answered');
    if (request.answerChoice === null || request.answerChoice === undefined) {
      return noop('text-only-answer');
    }
    if (request.answerChoice !== MERGE_CHOICE) return noop('not-merge');

    // 2. サーバーのジョブ (PR の番号で引く)。
    const jobs = await admin.jobs(['pr_open', 'merged']);
    const job = jobs.find(
      (candidate) => candidate.prNumber === target.prNumber,
    );
    if (!job) return noop('job-not-found');
    if (job.phase === 'merged') {
      if (job.headSha === target.headSha) {
        await settleAnswer(inbox, requestId, io);
      }
      return noop('already-merged');
    }
    if (job.phase !== 'pr_open') return noop('job-not-open');
    if (job.headSha !== target.headSha) return noop('head-changed');
    if (!job.branch?.startsWith('rule/')) return noop('not-a-rule-branch');

    // 3. GitHub の PR。
    const reader: GitHubReader = {
      process: io.process ?? new SpawnProcessPort(),
      cwd: io.cwd ?? repositoryRoot(),
      ...(io.wait ? { wait: io.wait } : {}),
    };
    try {
      await verifyGitHubPublisher({
        process: reader.process,
        repositoryUrl,
        ...(io.env.RULE_PR_ALLOWED_AUTHORS
          ? { additionalAllowedAuthors: io.env.RULE_PR_ALLOWED_AUTHORS }
          : {}),
        cwd: reader.cwd,
      });
    } catch {
      throw new FactoryError('gh-login');
    }
    const pr = await viewPr(reader, target.prNumber);
    if (pr.state === 'MERGED') {
      // 依頼のあとで変わった PR がマージされていたら、この答えの結果ではない。
      if (pr.headRefOid === target.headSha) {
        await settleAnswer(inbox, requestId, io);
      }
      return noop('already-merged');
    }
    if (pr.state !== 'OPEN') return noop('pr-not-open');
    if (pr.isDraft) return noop('pr-is-draft');
    if (pr.headRefOid !== target.headSha) return noop('head-changed');
    if (pr.headRefName !== job.branch || !pr.headRefName.startsWith('rule/')) {
      return noop('not-a-rule-branch');
    }
    if (pr.baseRefName !== 'main') return noop('base-not-main');
    if (pr.isCrossRepository) return noop('cross-repository');
    const allowed = allowedAuthors(
      repositoryUrl,
      io.env.RULE_PR_ALLOWED_AUTHORS,
    );
    if (pr.author === null || !allowed.has(pr.author.toLowerCase())) {
      return noop('author-not-allowed');
    }
    const checks = summarizeChecks(await prChecks(reader, target.prNumber));
    if (checks.status === 'failed') return noop('checks-failed');
    if (checks.status !== 'passed') return noop('checks-pending');

    // 4. マージ (先頭コミットを指定。再試行しない)。
    let merged: Awaited<ReturnType<ProcessPort['run']>>;
    try {
      merged = await reader.process.run({
        command: 'gh',
        args: [
          'pr',
          'merge',
          String(target.prNumber),
          '--merge',
          '--match-head-commit',
          target.headSha,
        ],
        cwd: reader.cwd,
        timeoutMs: 120_000,
      });
    } catch {
      throw new FactoryError('merge-failed');
    }
    if (merged.timedOut || merged.exitCode !== 0) {
      throw new FactoryError('merge-failed');
    }
    io.stdout(`MERGED pr:${String(target.prNumber)} job:${String(job.id)}\n`);
    await settleAnswer(inbox, requestId, io);
    return 0;
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  }
}
