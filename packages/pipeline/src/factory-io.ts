import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  PendingCxJudgement,
  PendingLocalScreening,
  PendingSideJudgement,
  PendingVerdictConfirmation,
  PipelineJob,
  ReconciliationDetail,
} from '@daifugo/server';

import type { AdminMutationRequest } from './confirmation.js';
import { FactoryError } from './factory-errors.js';
import { CX01_PROMPT_VERSION } from './judge-prompt.js';

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export type ScreeningListItem =
  | ({ stage: 'e6' } & PendingLocalScreening)
  | ({ stage: 'cx01' } & PendingCxJudgement)
  | ({ stage: 'confirmation' } & PendingVerdictConfirmation);

/** 確定を待つ項目 (Claude の判定を記録したあと、開発者の確定を待つもの)。 */
export type ConfirmationListItem = Extract<
  ScreeningListItem,
  { stage: 'confirmation' }
>;

export type FetchLike = (
  input: URL,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/**
 * 管理 API の呼び出し。エラーは、状態の番号だけを持つ FactoryError にする
 * (応答の本文はエラーに入れない)。
 */
export class FactoryAdminClient {
  readonly #baseUrl: URL;
  readonly #token: string;
  readonly #fetch: FetchLike;

  constructor(options: { baseUrl: URL; token: string; fetch?: FetchLike }) {
    this.#baseUrl = options.baseUrl;
    this.#token = options.token;
    this.#fetch = options.fetch ?? (fetch as unknown as FetchLike);
  }

  async #request(
    path: string,
    init: { method?: 'GET' | 'POST'; body?: unknown; query?: JsonObject } = {},
    accept: (status: number) => boolean = (status) =>
      status >= 200 && status < 300,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL(path, this.#baseUrl);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.#fetch(url, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${this.#token}`,
          ...(init.body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new FactoryError('network');
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new FactoryError('admin-api-non-json');
    }
    if (!accept(response.status)) {
      throw new FactoryError(`admin-api-${String(response.status)}`);
    }
    return { status: response.status, body };
  }

  async screening(): Promise<ScreeningListItem[]> {
    const { body } = await this.#request('/admin/pipeline/screening', {
      query: { promptVersion: CX01_PROMPT_VERSION },
    });
    const items = object(body)?.items;
    if (!Array.isArray(items)) throw new FactoryError('admin-api-shape');
    return items as ScreeningListItem[];
  }

  /**
   * E6 の L3 の判定を記録する (POST /admin/proposals/:id/check)。サーバーが計算した
   * 最終判定 (recorded のとき) と、記録の結果の status を返す。
   */
  async recordCheck(
    proposalId: string,
    payload: unknown,
  ): Promise<{ status: string; finalVerdict: string | null }> {
    const { body } = await this.#request(
      `/admin/proposals/${encodeURIComponent(proposalId)}/check`,
      { method: 'POST', body: payload },
      (status) => status === 200 || status === 404 || status === 409,
    );
    const result = object(body);
    const status = result?.status;
    const finalVerdict = object(result?.result)?.finalVerdict;
    return {
      status: typeof status === 'string' ? status : 'unknown',
      finalVerdict: typeof finalVerdict === 'string' ? finalVerdict : null,
    };
  }

  /**
   * CX-01 の AI の判定を記録する (POST /admin/proposals/:id/judge、`record_ai`)。
   * 確定の操作 (`confirm_rejection` など) は、この関数からは送らない。
   */
  async recordAiJudgement(
    proposalId: string,
    payload: unknown,
  ): Promise<string> {
    const { body } = await this.#request(
      `/admin/proposals/${encodeURIComponent(proposalId)}/judge`,
      { method: 'POST', body: { action: 'record_ai', payload } },
      (status) => status === 200 || status === 404 || status === 409,
    );
    const status = object(body)?.status;
    return typeof status === 'string' ? status : 'unknown';
  }

  async claudePending(limit: number): Promise<PendingSideJudgement[]> {
    const { body } = await this.#request(
      '/admin/pipeline/side-judgements/pending',
      {
        query: {
          side: 'claude',
          promptVersion: CX01_PROMPT_VERSION,
          limit: Math.min(500, limit),
        },
      },
    );
    const items = object(body)?.items;
    if (!Array.isArray(items)) throw new FactoryError('admin-api-shape');
    return items as PendingSideJudgement[];
  }

  /** 記録の結果の status だけを返す (recorded / already_recorded など)。 */
  async recordSide(proposalId: string, payload: unknown): Promise<string> {
    const { body } = await this.#request(
      `/admin/proposals/${encodeURIComponent(proposalId)}/side-judgement`,
      { method: 'POST', body: payload },
      (status) => status === 200 || status === 404 || status === 409,
    );
    const status = object(body)?.status;
    return typeof status === 'string' ? status : 'unknown';
  }

  async reconciliations(limit: number): Promise<ReconciliationDetail[]> {
    const { body } = await this.#request('/admin/pipeline/reconciliations', {
      query: { limit },
    });
    const items = object(body)?.items;
    if (!Array.isArray(items)) throw new FactoryError('admin-api-shape');
    return items as ReconciliationDetail[];
  }

  async reconciliation(id: number): Promise<ReconciliationDetail | null> {
    const { body } = await this.#request('/admin/pipeline/reconciliations', {
      query: { id },
    });
    const items = object(body)?.items;
    if (!Array.isArray(items)) throw new FactoryError('admin-api-shape');
    return (items[0] as ReconciliationDetail | undefined) ?? null;
  }

  /**
   * 進行中のジョブの行 (GET /admin/pipeline/jobs)。提案の本文は含まない。
   * この入口がない古い版のサーバーでは `server-without-job-list`。
   */
  async jobs(
    phases: readonly ('implementing' | 'pr_open' | 'merged')[],
  ): Promise<ListedJob[]> {
    let response: { status: number; body: unknown };
    try {
      response = await this.#request(
        '/admin/pipeline/jobs',
        { query: { phase: phases.join(',') } },
        (code) => code === 200 || code === 404,
      );
    } catch (error) {
      // この入口がない古い版のサーバーは、`/admin/` の知らない道を画面の HTML
      // (200) で返す。JSON でない応答は、古い版のサーバーとして扱う。
      if (
        error instanceof FactoryError &&
        error.kind === 'admin-api-non-json'
      ) {
        throw new FactoryError('server-without-job-list');
      }
      throw error;
    }
    const { status, body } = response;
    if (status === 404) throw new FactoryError('server-without-job-list');
    const items = object(body)?.items;
    if (!Array.isArray(items) || !items.every(listedJob)) {
      throw new FactoryError('admin-api-shape');
    }
    return items.filter((job) => phases.includes(job.phase as never));
  }

  /** 確定の操作を 1 回送る。404 と 409 は、本文の status を返す。 */
  async confirm(request: AdminMutationRequest): Promise<string> {
    const { body } = await this.#request(
      request.path,
      { method: 'POST', body: request.body },
      (status) => status === 200 || status === 404 || status === 409,
    );
    const status = object(body)?.status;
    return typeof status === 'string' ? status : 'unknown';
  }
}

/** 一覧の API が返すジョブの行 (内部向けのメモを除く)。 */
export type ListedJob = Pick<
  PipelineJob,
  | 'id'
  | 'proposalId'
  | 'phase'
  | 'attempt'
  | 'implementationAttempt'
  | 'ruleId'
  | 'branch'
  | 'prNumber'
  | 'headSha'
  | 'mergeSha'
  | 'createdAt'
  | 'updatedAt'
>;

const SHA = /^[0-9a-f]{40}$/u;

function listedJob(value: unknown): value is ListedJob {
  const job = object(value);
  const sha = (field: unknown) =>
    field === null || (typeof field === 'string' && SHA.test(field));
  return (
    job !== null &&
    Number.isSafeInteger(job.id) &&
    (job.id as number) > 0 &&
    typeof job.proposalId === 'string' &&
    typeof job.phase === 'string' &&
    typeof job.ruleId === 'string' &&
    (job.branch === null || typeof job.branch === 'string') &&
    (job.prNumber === null ||
      (Number.isSafeInteger(job.prNumber) && (job.prNumber as number) > 0)) &&
    sha(job.headSha) &&
    sha(job.mergeSha) &&
    Number.isSafeInteger(job.attempt) &&
    Number.isSafeInteger(job.implementationAttempt)
  );
}

/**
 * 工場の入口の、管理 API の宛先。DAIFUGO_ADMIN_URL (なければ ADMIN_PIPELINE_URL)。
 * 手元の既定値は使わない (設定の書き忘れで、別の宛先を見て依頼を取り下げたり、
 * 何もないと判断したりしないため)。なければ `config-admin-url`。
 */
export function adminUrlFromEnv(env: NodeJS.ProcessEnv): URL {
  const value =
    env.DAIFUGO_ADMIN_URL?.trim() || env.ADMIN_PIPELINE_URL?.trim() || '';
  if (value === '') throw new FactoryError('config-admin-url');
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('protocol');
    }
    return url;
  } catch {
    throw new FactoryError('config-admin-url');
  }
}

/** 管理 API の宛先とトークン (既存の implement:* と同じ API を、同じトークンで呼ぶため)。 */
export function adminSettingsFromEnv(env: NodeJS.ProcessEnv): {
  baseUrl: string;
  token: string;
} {
  const token = env.ADMIN_PIPELINE_TOKEN?.trim();
  if (!token) throw new FactoryError('config-token');
  const baseUrl = adminUrlFromEnv(env);
  return { baseUrl: baseUrl.toString().replace(/\/+$/u, ''), token };
}

export function adminClientFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl?: FetchLike,
): FactoryAdminClient {
  const token = env.ADMIN_PIPELINE_TOKEN?.trim();
  if (!token) throw new FactoryError('config-token');
  const baseUrl = adminUrlFromEnv(env);
  return new FactoryAdminClient({
    baseUrl,
    token,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

// ---------------------------------------------------------------------------
// 確認の窓口 (scripts/review-inbox.mjs を子プロセスで呼ぶ。ファイルを直接書かない)

export interface InboxRequest {
  id: string;
  kind: string;
  status: string;
  options: string[];
  ref: string | null;
  answerChoice: string | null;
  answeredAt: string | null;
  answerText: string | null;
  /** 依頼を出した側 (show --json の requestedBy)。 */
  requestedBy?: string | null;
}

const REQUEST_ID = /^R-\d{8}-[0-9a-f]{6}$/u;

/** このファイルから見た、リポジトリの scripts/review-inbox.mjs。 */
export function repositoryRoot(): string {
  // src/ と dist/ のどちらからでも、packages/pipeline/<dir>/ の 3 つ上が根。
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

export function defaultInboxScript(): string {
  // src/ と dist/ のどちらからでも、packages/pipeline/<dir>/ の 3 つ上が根。
  return resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../scripts/review-inbox.mjs',
  );
}

export function inboxDirFrom(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): string {
  const value = optionValue(argv, '--inbox-dir') ?? env.REVIEW_INBOX_DIR;
  if (!value || !isAbsolute(value)) throw new FactoryError('config-inbox-dir');
  // 置き場所は、すでにある通常のディレクトリだけ (シンボリックリンクでない)。
  // 作らない。「常に許可」の前方一致のあとに下位のパスを足されても、
  // 置き場所の下に新しいディレクトリを作らせないため。
  // `.`・`..`・空の部分は review-inbox.mjs も拒むが、ここでも拒む。
  const parts = value.replace(/\/+$/u, '').split('/').slice(1);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new FactoryError('config-inbox-dir');
  }
  try {
    const stats = lstatSync(value.replace(/\/+$/u, '') || '/');
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new FactoryError('config-inbox-dir');
    }
  } catch {
    throw new FactoryError('config-inbox-dir');
  }
  return value;
}

/** 値を取るオプション。2 回渡すことを拒む (許可の前方一致のあとに足されないように)。 */
export function optionValue(
  argv: readonly string[],
  name: string,
): string | undefined {
  if (argv.filter((arg) => arg === name).length > 1) {
    throw new FactoryError('usage-duplicate-option');
  }
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new FactoryError('usage-missing-value');
  }
  return value;
}

/** 答えを処理済みにする。付けられなかったら 1 行知らせるだけで、結果は変えない。 */
export async function settleAnswer(
  inbox: InboxClient,
  requestId: string,
  io: { stderr: (text: string) => void },
): Promise<void> {
  if (!(await inbox.settle(requestId))) {
    io.stderr(`WARN not-settled ${requestId}\n`);
  }
}

/** 知らないオプションと、余分な位置引数を拒む。 */
export function checkArguments(
  argv: readonly string[],
  valueOptions: readonly string[],
  flags: readonly string[],
): void {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (valueOptions.includes(arg)) {
      index += 1;
      continue;
    }
    if (!flags.includes(arg)) throw new FactoryError('usage-unknown-argument');
    if (argv.filter((value) => value === arg).length > 1) {
      throw new FactoryError('usage-duplicate-option');
    }
  }
}

export class InboxClient {
  readonly #dir: string;
  readonly #script: string;
  readonly #node: string;
  readonly #requestedBy: string;

  constructor(options: {
    dir: string;
    script?: string;
    node?: string;
    /** 依頼を出した側の名前 (既定は審査の工程)。 */
    requestedBy?: string;
  }) {
    this.#dir = options.dir;
    this.#script = options.script ?? defaultInboxScript();
    this.#node = options.node ?? process.execPath;
    this.#requestedBy = options.requestedBy ?? 'factory-judge';
  }

  #run(command: string, args: string[]): Promise<string> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        this.#node,
        [this.#script, command, '--dir', this.#dir, ...args],
        {
          // 窓口の道具は秘密を使わない。
          env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      // エラーの文は出さない (形の誤りの種類だけを返す)。
      child.stderr.resume();
      child.once('error', () => reject(new FactoryError(`inbox-${command}`)));
      child.once('close', (code) => {
        if (code === 0) resolvePromise(stdout);
        else reject(new FactoryError(`inbox-${command}`));
      });
    });
  }

  async list(): Promise<InboxRequest[]> {
    const output = await this.#run('list', ['--json']);
    let requests: unknown;
    try {
      requests = object(JSON.parse(output))?.requests;
    } catch {
      throw new FactoryError('inbox-list');
    }
    if (!Array.isArray(requests)) throw new FactoryError('inbox-list');
    return requests as InboxRequest[];
  }

  async show(id: string): Promise<InboxRequest> {
    if (!REQUEST_ID.test(id)) throw new FactoryError('usage-request-id');
    const output = await this.#run('show', [id, '--json']);
    try {
      const request = object(JSON.parse(output));
      if (!request) throw new Error('shape');
      return request as unknown as InboxRequest;
    } catch {
      throw new FactoryError('inbox-show');
    }
  }

  async add(input: {
    kind: string;
    options: readonly string[];
    ref: string;
    body: string;
  }): Promise<string> {
    const output = await this.#add(input, false);
    const id = output.trim();
    if (!REQUEST_ID.test(id)) throw new FactoryError('inbox-add');
    return id;
  }

  /**
   * 同じ ref の依頼が一度もなければ足す (`add --once`)。取り下げたものも含め、
   * あればそれの番号を `existed: true` で返す。依頼の中身は読まない。
   */
  async addOnce(input: {
    kind: string;
    options: readonly string[];
    ref: string;
    body: string;
  }): Promise<{ id: string; existed: boolean }> {
    const output = (await this.#add(input, true)).trim();
    const existed = output.startsWith('EXISTS ');
    const id = existed ? output.slice('EXISTS '.length) : output;
    if (!REQUEST_ID.test(id)) throw new FactoryError('inbox-add');
    return { id, existed };
  }

  async withdraw(id: string): Promise<void> {
    if (!REQUEST_ID.test(id)) throw new FactoryError('usage-request-id');
    await this.#run('withdraw', [id]);
  }

  /**
   * 答えを処理し終えた時刻を付ける。本番の操作が終わったあとに呼ぶので、失敗しても
   * 例外にせず false を返す (付かなかった答えは「止まっている」に出て、人が確かめる)。
   */
  async settle(id: string): Promise<boolean> {
    if (!REQUEST_ID.test(id)) return false;
    try {
      await this.#run('settle', [id]);
      return true;
    } catch {
      return false;
    }
  }

  async #add(
    input: {
      kind: string;
      options: readonly string[];
      ref: string;
      body: string;
    },
    once: boolean,
  ): Promise<string> {
    const work = await mkdtemp(join(tmpdir(), 'daifugo-factory-request-'));
    try {
      const file = join(work, 'body.md');
      await writeFile(file, input.body, { mode: 0o600 });
      return await this.#run('add', [
        '--kind',
        input.kind,
        '--requested-by',
        this.#requestedBy,
        ...(input.options.length > 0
          ? ['--options', input.options.join(',')]
          : []),
        '--ref',
        input.ref,
        ...(once ? ['--once'] : []),
        '--file',
        file,
      ]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
