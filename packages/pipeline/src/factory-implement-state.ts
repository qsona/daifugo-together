import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { StuckEvent } from './factory-implement-request.js';

/**
 * 実装の工程の状態ファイル (PRD §5.2)。作業ディレクトリの外
 * (`<IMPLEMENT_WORK_ROOT>/daifugo-factory-implement-state.json`) に置く。
 * Codex の sandbox からも、検収の sandbox からも書けない場所である。
 *
 * 消えた・壊れたときは、空として読み、サーバーのジョブの状態 (この工程の版
 * cx02-v6 が記録されたジョブ) と、確認の窓口の依頼から立て直す。
 */

export type Stage =
  /** サーバーを変える前 (queued から引き取る途中)。 */
  | 'claiming'
  /** retry のあと (branch も scaffold もない)。scaffold を push し直す。 */
  | 'adopted'
  /** implementing になり、scaffold を push した。 */
  | 'claimed'
  /** 作業ディレクトリができた。Codex の実行と検収をくり返す。 */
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
  /** Codex を実行した回数 (この試行で。時間切れも数える)。 */
  codexRuns: number;
  /** 次の Codex の実行で VIOLATIONS.txt を読ませるか。 */
  violations: boolean;
  /** 検収を通った 2 ファイルのハッシュ。 */
  hashes: { 'rule.ts': string; 'rule.test.ts': string } | null;
  stuck: { event: StuckEvent; requestId: string | null } | null;
  /** factory:implement-resolve が retry したあとの attempt (これと同じなら引き継ぐ)。 */
  adoptAttempt: number | null;
  /** いまの Codex の作業ディレクトリの名前 (codex-<n>)。 */
  codexDir: string | null;
  /** この試行で作った Codex の作業ディレクトリの数 (名前の連番)。 */
  codexSerial: number;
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
    Number.isSafeInteger(job.codexRuns) &&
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
        codexDir:
          typeof job.codexDir === 'string' &&
          /^codex-\d{1,6}-[0-9a-f]{8}$/u.test(job.codexDir)
            ? job.codexDir
            : null,
        codexSerial: Number.isSafeInteger(job.codexSerial)
          ? job.codexSerial
          : 0,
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
    codexRuns: 0,
    violations: false,
    hashes: null,
    stuck: null,
    adoptAttempt: null,
    codexDir: null,
    codexSerial: 0,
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
