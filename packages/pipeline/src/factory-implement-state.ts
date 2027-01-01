import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { StuckEvent } from './factory-implement-request.js';

/**
 * 実装の工程の状態ファイル (PRD §5.2)。作業ディレクトリの外
 * (`<IMPLEMENT_WORK_ROOT>/daifugo-factory-implement-state.json`) に置く。
 * 検収の sandbox からは書けない場所である。
 *
 * 消えた・壊れたときは、空として読み、サーバーのジョブの状態 (この工程の版
 * cx02-v7 が記録されたジョブ) と、確認の窓口の依頼から立て直す。
 */

export type Stage =
  /** サーバーを変える前 (queued から引き取る途中)。 */
  | 'claiming'
  /** retry のあと (branch も scaffold もない)。scaffold を push し直す。 */
  | 'adopted'
  /** implementing になり、scaffold を push した。 */
  | 'claimed'
  /** 作業ディレクトリができた。Claude の呼び出しと検収をくり返す。 */
  | 'prepared'
  /** 検収を通った。2 ファイルは accepted/ にある。 */
  | 'verified'
  /** 止まった (依頼を出した、または出す)。 */
  | 'stuck';

export interface JobState {
  jobId: number;
  ruleId: string;
  /** 引き取ったときのジョブの attempt (scaffold とブランチの版)。 */
  attempt: number;
  stage: Stage;
  /** 検収に通らなかった回数 (この試行で)。 */
  round: number;
  /** Claude を呼んだ回数 (この試行で。時間切れと、呼び出しの失敗も数える)。 */
  runs: number;
  /** Claude が返した下書き (draft/) があり、まだ検収していないか。 */
  drafted: boolean;
  /** いまの下書きの検収が、続けて時間切れになった回数。 */
  verifyTimeouts: number;
  /** 次の呼び出しで、前回の違反を渡すか。 */
  violations: boolean;
  /** 検収を通った 2 ファイルのハッシュ。 */
  hashes: { 'rule.ts': string; 'rule.test.ts': string } | null;
  stuck: {
    event: StuckEvent;
    requestId: string | null;
    /** 依頼を出せるまで残す、止まった理由 (Claude の文章と、秘密の種類)。 */
    message?: string;
    secretKinds?: string[];
  } | null;
  /** factory:implement-resolve が retry したあとの attempt (これと同じなら引き継ぐ)。 */
  adoptAttempt: number | null;
  updatedAt: number;
}

export interface RunFailures {
  /** 実行の全体が失敗で終わった回数 (続けて)。 */
  count: number;
  /** 続いた失敗の種類 (決まった語)。 */
  kinds: string[];
  /** 知らせを出した日 (日本時間の YYYYMMDD)。 */
  notifiedDay: string | null;
}

export interface StationState {
  version: 1;
  jobs: JobState[];
  runFailures?: RunFailures;
}

function validRunFailures(value: unknown): value is RunFailures {
  const failures = value as RunFailures | null;
  return (
    typeof failures === 'object' &&
    failures !== null &&
    Number.isSafeInteger(failures.count) &&
    Array.isArray(failures.kinds) &&
    failures.kinds.every((kind) => /^[a-z][a-z0-9-]{0,39}$/u.test(kind)) &&
    (failures.notifiedDay === null ||
      (typeof failures.notifiedDay === 'string' &&
        /^\d{8}$/u.test(failures.notifiedDay)))
  );
}

export const STATE_FILE_NAME = 'daifugo-factory-implement-state.json';

export function statePath(workRoot: string): string {
  return join(workRoot, STATE_FILE_NAME);
}

function validJob(value: unknown): value is JobState {
  const job = value as JobState | null;
  return (
    typeof job === 'object' &&
    job !== null &&
    Number.isSafeInteger(job.jobId) &&
    job.jobId > 0 &&
    typeof job.ruleId === 'string' &&
    Number.isSafeInteger(job.attempt) &&
    [
      'claiming',
      'adopted',
      'claimed',
      'prepared',
      'verified',
      'stuck',
    ].includes(job.stage) &&
    Number.isSafeInteger(job.round) &&
    Number.isSafeInteger(job.runs) &&
    typeof job.drafted === 'boolean' &&
    Number.isSafeInteger(job.verifyTimeouts) &&
    typeof job.violations === 'boolean'
  );
}

/** 読めなければ空 (立て直しは呼ぶ側)。 */
export function loadState(path: string): StationState {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      version?: unknown;
      jobs?: unknown;
      runFailures?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.jobs)) {
      return { version: 1, jobs: [] };
    }
    return {
      version: 1,
      jobs: parsed.jobs.filter(validJob).map((job) => ({
        ...job,
        hashes: job.hashes ?? null,
        stuck: job.stuck ?? null,
        adoptAttempt: job.adoptAttempt ?? null,
      })),
      ...(validRunFailures(parsed.runFailures)
        ? { runFailures: parsed.runFailures }
        : {}),
    };
  } catch {
    return { version: 1, jobs: [] };
  }
}

/** 書き換えは、一時ファイルからの rename で行う (途中で止められても壊れない)。 */
export function saveState(path: string, state: StationState): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function newJobState(
  jobId: number,
  ruleId: string,
  attempt: number,
  stage: Stage,
  now: number,
): JobState {
  return {
    jobId,
    ruleId,
    attempt,
    stage,
    round: 0,
    runs: 0,
    drafted: false,
    verifyTimeouts: 0,
    violations: false,
    hashes: null,
    stuck: null,
    adoptAttempt: null,
    updatedAt: now,
  };
}

/** ジョブの作業ディレクトリの根 (試行ごと)。 */
export function jobRoot(workRoot: string, job: JobState): string {
  return join(
    workRoot,
    `daifugo-factory-implement-${String(job.jobId)}-a${String(job.attempt)}`,
  );
}
