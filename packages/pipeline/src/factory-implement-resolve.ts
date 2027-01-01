import { errorKind, FactoryError } from './factory-errors.js';
import {
  FAIL_CHOICE,
  FAIL_ERROR_CODE,
  RETRY_CHOICE,
  STUCK_KIND,
  stuckOptions,
  stuckReferenceFrom,
} from './factory-implement-request.js';
import {
  loadState,
  newJobState,
  saveState,
  statePath,
} from './factory-implement-state.js';
import { implementLockPath, implementWorkRoot } from './factory-implement.js';
import { acquireLock } from './factory-judge.js';
import {
  adminSettingsFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  repositoryRoot,
  settleAnswer,
  type FetchLike,
} from './factory-io.js';
import { repositoryUrlFrom } from './factory-packets.js';
import { HttpPipelineJobPort } from './implementation-api.js';
import {
  prepareImplementationRetry,
  verifyGitHubPublisher,
} from './implementation-cli-workflow.js';
import {
  FACTORY_IMPLEMENTATION_PROMPT_VERSION,
  type PipelineJobPort,
} from './implementation-driver.js';
import { SpawnProcessPort, type ProcessPort } from './process.js';

/**
 * factory:implement-resolve — 開発者が確認の窓口で `implement-stuck` の依頼に答えたあと、
 * 窓口のセッションが 1 回実行する (受け入れ条件 10)。「常に許可」にしない。
 *
 * 依頼から読むのは、種類・状態・選んだ選択肢・ref (`implement:<ジョブ>@<試行>:<出来事>`)
 * だけ。文章の答えは実行しない。依頼が古い (ジョブがもう implementing でない、依頼の
 * 試行がいまの試行でない) ときは、何も変えずに `NOOP <理由>`。
 *
 * - retry: 既存の `implement:retry --kind failure` と同じ遷移 (prepareImplementationRetry)。
 *   そのあと、状態ファイルに「この試行を引き継ぐ」と書き、実装の工程が続きを進める。
 * - fail: 既存の `implement:fail` と同じ遷移 (提案者に通知が出る)。
 */

export interface FactoryImplementResolveIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  jobs?: PipelineJobPort;
  inbox?: InboxClient;
  process?: ProcessPort;
  cwd?: string;
  workRoot?: string;
  lockPath?: string;
  wait?: (delayMs: number) => Promise<void>;
}

export async function runFactoryImplementResolve(
  argv: readonly string[],
  io: FactoryImplementResolveIo,
): Promise<number> {
  const now = io.now ?? Date.now;
  const noop = (reason: string) => {
    io.stdout(`NOOP ${reason}\n`);
    return 0;
  };
  let release: (() => void) | null = null;
  try {
    checkArguments(argv, ['--request', '--inbox-dir'], []);
    const requestId = optionValue(argv, '--request');
    if (!requestId) {
      io.stderr('ERROR usage-request\n');
      return 1;
    }
    const inbox =
      io.inbox ?? new InboxClient({ dir: inboxDirFrom(argv, io.env) });
    const jobs =
      io.jobs ??
      new HttpPipelineJobPort({
        ...adminSettingsFromEnv(io.env),
        ...(io.fetch ? { fetch: io.fetch as unknown as typeof fetch } : {}),
      });

    // 実装の工程と重ならないように、同じロック (作業の根の下) を取る。
    const workRoot = implementWorkRoot(io.env, io.workRoot);
    release = acquireLock(io.lockPath ?? implementLockPath(workRoot), now);
    if (!release) {
      io.stderr('ERROR busy\n');
      return 1;
    }

    // 1. 依頼 (種類・状態・答え・ref だけ)。
    const request = await inbox.show(requestId);
    if (request.kind !== STUCK_KIND) return noop('not-an-implement-request');
    // 実装の工程が出した依頼だけ (手で足した依頼で、ほかのジョブを動かさない)。
    if (request.requestedBy !== 'factory-implement') {
      return noop('not-from-implement-station');
    }
    const target = stuckReferenceFrom(request.ref);
    if (!target) return noop('no-reference');
    if (request.status !== 'answered') return noop('not-answered');
    if (request.answerChoice === null || request.answerChoice === undefined) {
      return noop('text-only-answer');
    }
    if (
      request.answerChoice !== RETRY_CHOICE &&
      request.answerChoice !== FAIL_CHOICE
    ) {
      return noop('unknown-choice');
    }

    // 2. いまのジョブ。
    const item = await jobs.resume(target.jobId);
    if (!item) return noop('job-not-found');
    if (item.job.phase !== 'implementing') return noop('job-not-implementing');
    if (item.job.attempt !== target.attempt) return noop('stale-attempt');
    // この工程が引き取ったジョブ (版 cx02-v7) だけ。開発者のセッションのジョブには触れない。
    if (item.job.promptVersion !== FACTORY_IMPLEMENTATION_PROMPT_VERSION) {
      return noop('not-a-station-job');
    }
    // 選択肢を、いまのジョブから計算し直す (依頼のあとで変わっていれば実行しない)。
    if (!stuckOptions(target.event, item.job).includes(request.answerChoice)) {
      return noop('choice-not-executable');
    }

    if (request.answerChoice === FAIL_CHOICE) {
      const result = await jobs.fail(item.job.id, {
        from: 'implementing',
        errorCode: FAIL_ERROR_CODE[target.event],
        errorNote: `factory:implement stopped (${target.event}); developer chose fail via review inbox`,
      });
      if (result.status === 'already_failed') {
        await settleAnswer(inbox, requestId, io);
        return noop('already-failed');
      }
      if (result.status !== 'failed') {
        throw new FactoryError(`fail-${result.status.replaceAll('_', '-')}`);
      }
      io.stdout(`FAILED job:${String(item.job.id)}\n`);
      await settleAnswer(inbox, requestId, io);
      return 0;
    }

    // retry: 既存の implement:retry --kind failure と同じ遷移。
    const repositoryUrl = repositoryUrlFrom(io.env);
    const processPort = io.process ?? new SpawnProcessPort();
    const cwd = io.cwd ?? repositoryRoot();
    try {
      await verifyGitHubPublisher({
        process: processPort,
        repositoryUrl,
        ...(io.env.RULE_PR_ALLOWED_AUTHORS
          ? { additionalAllowedAuthors: io.env.RULE_PR_ALLOWED_AUTHORS }
          : {}),
        cwd,
      });
    } catch {
      throw new FactoryError('gh-login');
    }
    let retried: Awaited<ReturnType<typeof prepareImplementationRetry>>;
    try {
      retried = await prepareImplementationRetry({
        jobs,
        process: processPort,
        repositoryUrl: io.env.RULE_REPOSITORY_URL!.trim(),
        cwd,
        jobId: item.job.id,
        kind: 'failure',
        ...(io.wait ? { wait: io.wait } : {}),
      });
    } catch {
      throw new FactoryError('retry-failed');
    }
    // 実装の工程に、新しい試行を引き継がせる。
    const path = statePath(workRoot);
    const state = loadState(path);
    const entry =
      state.jobs.find((job) => job.jobId === item.job.id) ??
      newJobState(item.job.id, item.job.ruleId, target.attempt, 'stuck', now());
    entry.adoptAttempt = retried.job.attempt;
    entry.updatedAt = now();
    state.jobs = [
      ...state.jobs.filter((job) => job.jobId !== item.job.id),
      entry,
    ];
    saveState(path, state);
    io.stdout(
      `RETRIED job:${String(item.job.id)} attempt:${String(retried.job.attempt)}\n`,
    );
    await settleAnswer(inbox, requestId, io);
    return 0;
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  } finally {
    release?.();
  }
}
