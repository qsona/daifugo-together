import { REQUIRED_RULE_CHECKS } from './ci-monitor.js';
import { FactoryError } from './factory-errors.js';
import { runTransient } from './implementation-cli-workflow.js';
import type { ProcessPort, ProcessResult } from './process.js';

/**
 * 工場の連鎖が使う、GitHub と git の読み取り (`gh` と `git` を ProcessPort で呼ぶ)。
 *
 * 失敗は、決まった形のエラーの種類 (FactoryError) にする。`gh`・`git` の標準エラー、
 * PR の題や本文、コミットメッセージ、検査のログを、エラーに入れない。
 * 書き込み (マージ、release への push) は、ここには置かない。
 */

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

const SHA = /^[0-9a-f]{40}$/u;
const READ_TIMEOUT_MS = 60_000;

export interface GitHubReader {
  process: ProcessPort;
  cwd: string;
  wait?: (delayMs: number) => Promise<void>;
}

async function run(
  reader: GitHubReader,
  command: 'gh' | 'git',
  args: string[],
  kind: string,
  allowExitCodes = [0],
): Promise<ProcessResult> {
  let result: ProcessResult;
  try {
    result = await runTransient(
      reader.process,
      { command, args, cwd: reader.cwd, timeoutMs: READ_TIMEOUT_MS },
      {
        allowExitCodes,
        ...(reader.wait ? { wait: reader.wait } : {}),
      },
    );
  } catch {
    throw new FactoryError(kind);
  }
  if (
    result.timedOut ||
    result.exitCode === null ||
    !allowExitCodes.includes(result.exitCode)
  ) {
    throw new FactoryError(kind);
  }
  return result;
}

function parseJson(text: string, kind: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new FactoryError(kind);
  }
}

// ---------------------------------------------------------------------------
// PR

export interface PrView {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
  /** 作成者の login (GitHub の login の形でなければ null)。 */
  author: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeCommit: string | null;
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;

export async function viewPr(
  reader: GitHubReader,
  prNumber: number,
): Promise<PrView> {
  const result = await run(
    reader,
    'gh',
    [
      'pr',
      'view',
      String(prNumber),
      '--json',
      'number,state,isDraft,headRefOid,headRefName,baseRefName,isCrossRepository,author,additions,deletions,changedFiles,mergeCommit',
    ],
    'gh-pr-view',
  );
  const pr = object(parseJson(result.stdout, 'gh-pr-view'));
  const login = object(pr?.author)?.login;
  const mergeCommit = object(pr?.mergeCommit)?.oid;
  if (
    !pr ||
    pr.number !== prNumber ||
    !['OPEN', 'CLOSED', 'MERGED'].includes(String(pr.state)) ||
    typeof pr.headRefOid !== 'string' ||
    !SHA.test(pr.headRefOid) ||
    typeof pr.headRefName !== 'string' ||
    typeof pr.baseRefName !== 'string' ||
    !Number.isSafeInteger(pr.additions) ||
    !Number.isSafeInteger(pr.deletions) ||
    !Number.isSafeInteger(pr.changedFiles)
  ) {
    throw new FactoryError('gh-pr-view');
  }
  return {
    number: prNumber,
    state: pr.state as PrView['state'],
    isDraft: pr.isDraft === true,
    headRefOid: pr.headRefOid,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    isCrossRepository: pr.isCrossRepository !== false,
    author: typeof login === 'string' && LOGIN.test(login) ? login : null,
    additions: pr.additions as number,
    deletions: pr.deletions as number,
    changedFiles: pr.changedFiles as number,
    mergeCommit:
      typeof mergeCommit === 'string' && SHA.test(mergeCommit)
        ? mergeCommit
        : null,
  };
}

export interface PrCheck {
  name: string;
  /** gh の分類: pass / fail / pending / skipping / cancel。 */
  bucket: string;
}

export async function prChecks(
  reader: GitHubReader,
  prNumber: number,
): Promise<PrCheck[]> {
  // `gh pr checks` は、失敗があると 1、実行中があると 8 で終わる (JSON は出る)。
  const result = await run(
    reader,
    'gh',
    ['pr', 'checks', String(prNumber), '--json', 'name,bucket'],
    'gh-pr-checks',
    [0, 1, 8],
  );
  // 失敗で終わって何も出していない (認証・通信の失敗など) ときは、検査が
  // 実行中とは扱わずに止める。
  if (result.exitCode !== 0 && result.stdout.trim() === '') {
    throw new FactoryError('gh-pr-checks');
  }
  const checks = parseJson(result.stdout || '[]', 'gh-pr-checks');
  if (
    !Array.isArray(checks) ||
    !checks.every(
      (check) =>
        typeof object(check)?.name === 'string' &&
        typeof object(check)?.bucket === 'string',
    )
  ) {
    throw new FactoryError('gh-pr-checks');
  }
  return (checks as JsonObject[]).map((check) => ({
    name: check.name as string,
    bucket: check.bucket as string,
  }));
}

export type RequiredCheckName = (typeof REQUIRED_RULE_CHECKS)[number];
export type RequiredCheckState =
  'pass' | 'fail' | 'pending' | 'missing' | 'duplicate';

export interface ChecksSummary {
  /**
   * passed: 必須の 4 つがそれぞれ 1 回ずつ成功し、ほかの検査にも失敗・実行中がない。
   * failed: どれかの検査が失敗か取り消し。pending: それ以外 (まだ終わっていない)。
   */
  status: 'passed' | 'failed' | 'pending';
  required: Record<RequiredCheckName, RequiredCheckState>;
  /** 必須でない検査の件数 (名前は外から来た文字列なので出さない)。 */
  others: { passed: number; failed: number; pending: number };
}

function bucketState(bucket: string): 'pass' | 'fail' | 'pending' {
  if (bucket === 'pass' || bucket === 'skipping') return 'pass';
  if (bucket === 'fail' || bucket === 'cancel') return 'fail';
  return 'pending';
}

export function summarizeChecks(checks: readonly PrCheck[]): ChecksSummary {
  const required = {} as Record<RequiredCheckName, RequiredCheckState>;
  for (const name of REQUIRED_RULE_CHECKS) {
    const matches = checks.filter((check) => check.name === name);
    if (matches.length === 0) required[name] = 'missing';
    else if (matches.length > 1) required[name] = 'duplicate';
    // 必須の検査の skipping は、成功とみなさない (ルールの PR では必ず走るため)。
    else if (matches[0]!.bucket === 'pass') required[name] = 'pass';
    else
      required[name] =
        bucketState(matches[0]!.bucket) === 'fail' ? 'fail' : 'pending';
  }
  const others = { passed: 0, failed: 0, pending: 0 };
  for (const check of checks) {
    if ((REQUIRED_RULE_CHECKS as readonly string[]).includes(check.name)) {
      continue;
    }
    const state = bucketState(check.bucket);
    if (state === 'pass') others.passed += 1;
    else if (state === 'fail') others.failed += 1;
    else others.pending += 1;
  }
  const states = Object.values(required);
  const failed =
    others.failed > 0 ||
    states.includes('fail') ||
    states.includes('duplicate');
  const passed =
    !failed &&
    others.pending === 0 &&
    states.every((state) => state === 'pass');
  return {
    status: failed ? 'failed' : passed ? 'passed' : 'pending',
    required,
    others,
  };
}

/** PR の差分 (外から来た文章。道具を持たないモデルにだけ渡す)。 */
export async function prDiff(
  reader: GitHubReader,
  prNumber: number,
): Promise<string> {
  const result = await run(
    reader,
    'gh',
    ['pr', 'diff', String(prNumber)],
    'gh-pr-diff',
  );
  return result.stdout;
}

// ---------------------------------------------------------------------------
// Actions の実行

export interface WorkflowRun {
  id: number;
  event: string;
  status: string;
  conclusion: string;
  headSha: string;
  headBranch: string;
  createdAt: string;
  /** 最後に更新された時刻 (終わった実行では、ほぼ終わった時刻)。 */
  updatedAt: string;
}

export type WorkflowFile = 'ci.yml' | 'deploy.yml' | 'rule-version-bump.yml';

const RUN_FIELDS =
  'databaseId,event,status,conclusion,headSha,headBranch,createdAt,updatedAt';

function parseRuns(stdout: string): WorkflowRun[] {
  const runs = parseJson(stdout || '[]', 'gh-run-list');
  if (!Array.isArray(runs)) throw new FactoryError('gh-run-list');
  return (runs as unknown[])
    .map(object)
    .filter(
      (value): value is JsonObject =>
        value !== null &&
        Number.isSafeInteger(value.databaseId) &&
        typeof value.event === 'string' &&
        typeof value.status === 'string' &&
        typeof value.headSha === 'string' &&
        typeof value.headBranch === 'string' &&
        typeof value.createdAt === 'string',
    )
    .map((value) => ({
      id: value.databaseId as number,
      event: value.event as string,
      status: value.status as string,
      conclusion: typeof value.conclusion === 'string' ? value.conclusion : '',
      headSha: value.headSha as string,
      headBranch: value.headBranch as string,
      createdAt: value.createdAt as string,
      updatedAt:
        typeof value.updatedAt === 'string'
          ? value.updatedAt
          : (value.createdAt as string),
    }))
    .sort(
      (left, right) =>
        Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
        right.id - left.id,
    );
}

/** そのコミットで走った、ワークフローの実行 (新しい順)。 */
export async function workflowRuns(
  reader: GitHubReader,
  workflow: WorkflowFile,
  sha: string,
): Promise<WorkflowRun[]> {
  if (!SHA.test(sha)) throw new FactoryError('git-sha');
  const result = await run(
    reader,
    'gh',
    [
      'run',
      'list',
      '--workflow',
      workflow,
      '--commit',
      sha,
      '--limit',
      '20',
      '--json',
      RUN_FIELDS,
    ],
    'gh-run-list',
  );
  return parseRuns(result.stdout).filter((value) => value.headSha === sha);
}

/** ワークフローの最近の実行 (コミットで絞らない。新しい順)。 */
export async function recentWorkflowRuns(
  reader: GitHubReader,
  workflow: WorkflowFile,
  limit = 30,
): Promise<WorkflowRun[]> {
  const result = await run(
    reader,
    'gh',
    [
      'run',
      'list',
      '--workflow',
      workflow,
      '--limit',
      String(limit),
      '--json',
      RUN_FIELDS,
    ],
    'gh-run-list',
  );
  return parseRuns(result.stdout);
}

/** 起動の遅れや時計のずれの幅。 */
const DEPLOY_LINK_SLACK_MS = 2 * 60 * 1000;

/**
 * release の CI の実行のあとで起動した、デプロイ (`deploy.yml`) の実行を探す。
 * deploy.yml は workflow_run で起動し、その実行の headSha は、起動した時点の
 * main の先頭になる (release の先頭とは限らない)。そのため、headSha ではなく、
 * release の CI の実行が終わったあとで最初に作られた workflow_run の実行で結ぶ。
 * 見つからなければ null (まだ起動していない)。
 */
export function deployRunAfter(
  releaseCi: WorkflowRun,
  deployRuns: readonly WorkflowRun[],
): WorkflowRun | null {
  const started = Date.parse(releaseCi.createdAt);
  const finished = Date.parse(releaseCi.updatedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return null;
  const after = deployRuns
    .filter((candidate) => {
      const created = Date.parse(candidate.createdAt);
      return (
        candidate.event === 'workflow_run' &&
        Number.isFinite(created) &&
        created > started &&
        created >= finished - DEPLOY_LINK_SLACK_MS
      );
    })
    .sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
        left.id - right.id,
    );
  return after[0] ?? null;
}

export type RunsVerdict =
  | { state: 'success'; run: WorkflowRun }
  | { state: 'failure'; run: WorkflowRun }
  | { state: 'pending' }
  | { state: 'none' };

/**
 * 実行の一覧から、そのコミットの結果を決める。1 つでも成功していれば成功
 * (同じコミットなので、中身は同じ)。成功がなく、いちばん新しい実行が終わって
 * 失敗・取り消し・時間切れなら失敗。それ以外は待つ。
 */
export function runsVerdict(runs: readonly WorkflowRun[]): RunsVerdict {
  const success = runs.find(
    (run) => run.status === 'completed' && run.conclusion === 'success',
  );
  if (success) return { state: 'success', run: success };
  const latest = runs[0];
  if (!latest) return { state: 'none' };
  if (latest.status !== 'completed') return { state: 'pending' };
  if (
    ['failure', 'cancelled', 'timed_out', 'startup_failure'].includes(
      latest.conclusion,
    )
  ) {
    return { state: 'failure', run: latest };
  }
  return { state: 'pending' };
}

// ---------------------------------------------------------------------------
// git

export async function fetchMainAndRelease(reader: GitHubReader): Promise<void> {
  await run(
    reader,
    'git',
    ['fetch', '--quiet', '--no-tags', 'origin', 'main', 'release'],
    'git-fetch',
  );
}

export async function revParse(
  reader: GitHubReader,
  ref: 'refs/remotes/origin/main' | 'refs/remotes/origin/release',
): Promise<string> {
  const result = await run(reader, 'git', ['rev-parse', ref], 'git-rev-parse');
  const sha = result.stdout.trim();
  if (!SHA.test(sha)) throw new FactoryError('git-rev-parse');
  return sha;
}

export async function isAncestor(
  reader: GitHubReader,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!SHA.test(ancestor) || !SHA.test(descendant)) {
    throw new FactoryError('git-sha');
  }
  const result = await run(
    reader,
    'git',
    ['merge-base', '--is-ancestor', ancestor, descendant],
    'git-merge-base',
    [0, 1],
  );
  return result.exitCode === 0;
}

/**
 * そのコミットの rule-bundles.json に、ルールの版の記録 (版と hash) があるか。
 * ルールの PR は版の記録を足せないので、マージのあとに main の上で記録される
 * (rule-version-bump.yml)。
 */
export async function hasVersionRecord(
  reader: GitHubReader,
  sha: string,
  ruleId: string,
): Promise<boolean> {
  if (!SHA.test(sha)) throw new FactoryError('git-sha');
  const result = await run(
    reader,
    'git',
    ['show', `${sha}:packages/rules/rule-bundles.json`],
    'git-show',
  );
  const bundles = object(parseJson(result.stdout, 'git-show'));
  const entry = object(bundles?.[ruleId]);
  return (
    entry !== null &&
    Number.isSafeInteger(entry.version) &&
    typeof entry.hash === 'string' &&
    /^[0-9a-f]{64}$/u.test(entry.hash)
  );
}

export interface CommitLine {
  sha: string;
  /** コミットの題 (外から来た文章。引用にしてだけ使う)。 */
  subject: string;
}

/** `from..to` のコミット (新しい順、上限つき)。 */
export async function commitsBetween(
  reader: GitHubReader,
  from: string,
  to: string,
  limit = 50,
): Promise<{ commits: CommitLine[]; total: number }> {
  if (!SHA.test(from) || !SHA.test(to)) throw new FactoryError('git-sha');
  const counted = await run(
    reader,
    'git',
    ['rev-list', '--count', `${from}..${to}`],
    'git-rev-list',
  );
  const total = Number(counted.stdout.trim());
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new FactoryError('git-rev-list');
  }
  const result = await run(
    reader,
    'git',
    [
      'log',
      `--max-count=${String(limit)}`,
      '--format=%H%x09%s',
      `${from}..${to}`,
    ],
    'git-log',
  );
  const commits = result.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const tab = line.indexOf('\t');
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    })
    .filter((commit) => SHA.test(commit.sha));
  return { commits, total };
}
