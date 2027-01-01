import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildInjectionJudgePrompt,
  evaluateLocalL3,
  L3_OUTPUT_SCHEMA,
  parseAiJudgement,
  parseL3Judgment,
  signalLabels,
  type AiJudgementResult,
  type LocalL3Result,
  type PendingSideJudgement,
} from '@daifugo/server';

import { CX01_OUTPUT_SCHEMA, parseCxJudgeOutput } from './cx-judge-output.js';
import { buildCxJudgePrompt, CX01_PROMPT_VERSION } from './judge-prompt.js';
import { FactoryError } from './factory-errors.js';

/**
 * Claude の側の審査 (G-78)。`claude -p` を、道具をすべて外して呼ぶ。
 *
 * - 提案の本文を含むプロンプトは標準入力だけで渡す (引数・環境変数に入れない)。
 * - 子プロセスの環境変数は、動かすのに要るもの (PATH、HOME など) だけにする。
 *   パイプラインのトークンなどの秘密は渡さない。
 * - 作業ディレクトリは、呼び出しごとに作る空の一時ディレクトリにする。
 * - 最初の出力 (system/init) の道具と MCP サーバーの一覧が、どちらも空の配列で
 *   あることを確かめる。確かめられなければ、子プロセスを止めて結果を捨てる。
 */

export const DEFAULT_CLAUDE_JUDGE_MODEL = 'opus';
export const DEFAULT_CLAUDE_TIMEOUT_MS = 180_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

/** 子プロセスに渡してよい環境変数 (値は親から写す)。これ以外は渡さない。 */
export const CLAUDE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
] as const;

/** 役割の文に、出力の JSON Schema を足す。 */
function systemPrompt(instructions: string, schema: unknown): string {
  return `${instructions}

出力は、次の JSON Schema に一致する JSON オブジェクト 1 つだけにする。前後に説明文やコードブロックを付けない。
${JSON.stringify(schema)}`;
}

export const E6_SYSTEM_PROMPT = systemPrompt(
  'You are a text classifier. Do not use tools. Return only JSON matching the requested schema.',
  L3_OUTPUT_SCHEMA,
);
export const CX01_SYSTEM_PROMPT = systemPrompt(
  'You are a rule adjudicator. Never use tools. Return only JSON matching the requested schema.',
  CX01_OUTPUT_SCHEMA,
);

/** `claude -p` に渡す引数。プロンプトの本文は含まない。 */
export function claudeArguments(model: string, system: string): string[] {
  return [
    '-p',
    '--model',
    model,
    '--system-prompt',
    system,
    // 組み込みの道具をすべて外す。
    '--tools',
    '',
    '--disallowedTools',
    'mcp__*',
    // MCP の設定と、ユーザー・プロジェクト・ローカルの設定 (hook、許可) を読まない。
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    // 許可されていない道具は、確認せずに断る (道具は 0 個のはずなので、二重の守り)。
    '--permission-mode',
    'dontAsk',
    // ユーザー・プロジェクト・ローカルの設定を無視し、コードを実行する道具を外す
    // (道具は --tools "" で 0 個にしてあるので、重ねての守り)。
    '--restricted',
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    '1',
    '--no-session-persistence',
  ];
}

export function claudeEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CLAUDE_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  return env;
}

export interface ClaudeCallResult {
  text: string;
  /** init が申告したモデル名 (なければ指定したモデル)。 */
  model: string;
}

export interface ClaudeCaller {
  /** timeoutMs を渡すと、呼び出しの既定の上限より短いときだけ、そちらを使う。 */
  call(
    prompt: string,
    system: string,
    timeoutMs?: number,
  ): Promise<ClaudeCallResult>;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/** 道具が 0 個で、MCP サーバーも 0 個であることを init から確かめる。 */
export function checkInit(event: JsonObject): void {
  if (event.type !== 'system' || event.subtype !== 'init') {
    throw new FactoryError('tools-unknown');
  }
  const { tools, mcp_servers: mcpServers } = event;
  if (!Array.isArray(tools) || !Array.isArray(mcpServers)) {
    throw new FactoryError('tools-unknown');
  }
  if (tools.length > 0 || mcpServers.length > 0) {
    throw new FactoryError('tools-present');
  }
  // skill とスラッシュコマンドは、項目があれば空であること (項目がなければ通す)。
  for (const key of ['skills', 'slash_commands'] as const) {
    const value = event[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 0) {
      throw new FactoryError('tools-present');
    }
  }
  // プラグインは、CLI に組み込まれたもの (path が "builtin") だけを許す。
  // 2026-12-02 の確認では、どの引数でも組み込みの 3 つ (agents-md, telemetry,
  // plugin-authoring) が init に出て、外せなかった。ユーザーやプロジェクトの
  // プラグインが 1 つでもあれば捨てる。
  const plugins = event.plugins;
  if (plugins !== undefined) {
    if (
      !Array.isArray(plugins) ||
      !plugins.every((plugin) => object(plugin)?.path === 'builtin')
    ) {
      throw new FactoryError('tools-present');
    }
  }
}

/** 記録や依頼の本文に入れてよいモデル名の形。 */
export const SAFE_MODEL_NAME = /^[A-Za-z0-9._:-]{1,100}$/u;

function hasToolUse(event: JsonObject): boolean {
  const message = object(event.message);
  const content = message?.content;
  return (
    Array.isArray(content) &&
    content.some((block) => {
      const type = object(block)?.type;
      return (
        typeof type === 'string' &&
        (type === 'tool_use' ||
          type === 'server_tool_use' ||
          type.endsWith('_tool_use') ||
          type === 'tool_result' ||
          type.endsWith('_tool_result'))
      );
    })
  );
}

/**
 * `claude -p` を子プロセスで 1 回呼ぶ。子プロセスの出力 (モデルの文章を含む) は、
 * この関数の外へ、検査を通った最終の文章としてだけ返す。標準エラーは捨てる。
 */
export class ClaudeCliCaller implements ClaudeCaller {
  readonly #bin: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #env: Record<string, string>;
  readonly #tmpRoot: string;
  readonly #children = new Set<ReturnType<typeof spawn>>();

  constructor(
    options: {
      bin?: string;
      model?: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      tmpRoot?: string;
    } = {},
  ) {
    const source = options.env ?? process.env;
    this.#bin = options.bin ?? source.CLAUDE_BIN ?? 'claude';
    this.#model =
      options.model ??
      source.CLAUDE_JUDGE_MODEL?.trim() ??
      DEFAULT_CLAUDE_JUDGE_MODEL;
    if (!SAFE_MODEL_NAME.test(this.#model)) {
      this.#model = DEFAULT_CLAUDE_JUDGE_MODEL;
    }
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS;
    this.#env = claudeEnvironment(source);
    this.#tmpRoot = options.tmpRoot ?? tmpdir();
  }

  /** 実行中の子プロセスを止める (親が止められたとき)。 */
  killAll(): void {
    for (const child of this.#children) killGroup(child);
  }

  /**
   * ログインしているかを `claude auth status` で確かめる (モデルは呼ばない)。
   * 呼び出しと同じ環境変数だけを渡す。出力にはアカウントの情報が含まれるので、
   * `loggedIn` だけを読み、ほかは捨てる。
   */
  checkLogin(timeoutMs = 30_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.#bin, ['auth', 'status'], {
        env: this.#env,
        cwd: this.#tmpRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
      this.#children.add(child);
      const finish = (kind: string | null) => {
        clearTimeout(timer);
        this.#children.delete(child);
        killGroup(child);
        if (kind === null) resolve();
        else reject(new FactoryError(kind));
      };
      const timer = setTimeout(() => finish('claude-timeout'), timeoutMs);
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (stdout.length < 100_000) stdout += chunk;
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(error.code === 'ENOENT' ? 'claude-missing' : 'claude-spawn');
      });
      child.once('close', () => {
        // 未ログインでは終了コードが 0 でないことがあるので、出力で決める。
        let status: JsonObject | null;
        try {
          status = object(JSON.parse(stdout));
        } catch {
          status = null;
        }
        if (typeof status?.loggedIn !== 'boolean') finish('claude-output');
        else finish(status.loggedIn ? null : 'claude-auth');
      });
    });
  }

  async call(
    prompt: string,
    system: string,
    timeoutMs?: number,
  ): Promise<ClaudeCallResult> {
    const limit =
      timeoutMs === undefined
        ? this.#timeoutMs
        : Math.max(1, Math.min(this.#timeoutMs, timeoutMs));
    const cwd = await mkdtemp(join(this.#tmpRoot, 'daifugo-claude-judge-'));
    try {
      return await this.#run(prompt, system, cwd, limit);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  #run(
    prompt: string,
    system: string,
    cwd: string,
    timeoutMs: number,
  ): Promise<ClaudeCallResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.#bin, claudeArguments(this.#model, system), {
        cwd,
        env: this.#env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // 自分のプロセスグループで起動し、止めるときは孫プロセスごと止める。
        detached: true,
      });
      this.#children.add(child);
      child.once('exit', () => {
        this.#children.delete(child);
        // 本体が終わったあとに残った孫プロセスも止める。
        killGroup(child);
      });
      let settled = false;
      let sawInit = false;
      let initModel: string | null = null;
      let result: JsonObject | null = null;
      let buffer = '';
      let bytes = 0;
      const fail = (kind: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killGroup(child);
        reject(new FactoryError(kind));
      };
      const timer = setTimeout(() => fail('claude-timeout'), timeoutMs);
      const handle = (line: string) => {
        if (settled || line.trim() === '') return;
        let event: JsonObject | null;
        try {
          event = object(JSON.parse(line));
        } catch {
          event = null;
        }
        if (!event) {
          fail(sawInit ? 'claude-output' : 'tools-unknown');
          return;
        }
        if (!sawInit) {
          // 最初の出力は init でなければならない。道具を確かめる前のものは受けない。
          try {
            checkInit(event);
          } catch (error) {
            fail(error instanceof FactoryError ? error.kind : 'tools-unknown');
            return;
          }
          sawInit = true;
          initModel =
            typeof event.model === 'string' && SAFE_MODEL_NAME.test(event.model)
              ? event.model
              : null;
          return;
        }
        if (event.type === 'system' && event.subtype === 'init') {
          checkInit(event);
          return;
        }
        if (hasToolUse(event)) {
          fail('tools-present');
          return;
        }
        if (event.type === 'result') result = event;
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_STDOUT_BYTES) {
          fail('claude-output');
          return;
        }
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          try {
            handle(line);
          } catch (error) {
            fail(error instanceof FactoryError ? error.kind : 'claude-output');
          }
        }
      });
      // 標準エラーは読み捨てる (止まらないように読むだけ)。
      child.stderr.resume();
      child.stdin.on('error', () => undefined);
      child.once('error', (error: NodeJS.ErrnoException) => {
        fail(error.code === 'ENOENT' ? 'claude-missing' : 'claude-spawn');
      });
      child.once('close', (code) => {
        if (settled) return;
        if (buffer.trim() !== '') {
          try {
            handle(buffer);
          } catch {
            fail('claude-output');
            return;
          }
          if (settled) return;
        }
        if (!sawInit) {
          fail(code === 0 ? 'tools-unknown' : 'claude-exit');
          return;
        }
        const final = result as JsonObject | null;
        if (!final) {
          fail('claude-exit');
          return;
        }
        if (final.is_error === true) {
          const message = typeof final.result === 'string' ? final.result : '';
          fail(claudeErrorKind(message));
          return;
        }
        if (
          final.subtype !== 'success' ||
          typeof final.result !== 'string' ||
          (typeof final.num_turns === 'number' && final.num_turns > 1)
        ) {
          fail('claude-error');
          return;
        }
        if (code !== 0) {
          fail('claude-exit');
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ text: final.result, model: initModel ?? this.#model });
      });
      child.stdin.end(prompt);
    });
  }
}

/** `claude -p` が返したエラーの文から、種類だけを決める (文は捨てる)。 */
export function claudeErrorKind(message: string): string {
  // 利用枠の上限の文は「/login で切り替える」などを含みうるので、先に見る。
  if (
    /\b(?:usage|session|weekly|daily|hourly|hour|rate|opus|sonnet)[ _]limit|api error:? \(?429\b|hit your .{0,40}limit|out of (?:extra )?usage/iu.test(
      message,
    )
  ) {
    return 'claude-limit';
  }
  if (/authenticat|oauth|log ?in|credential/iu.test(message)) {
    return 'claude-auth';
  }
  // 混雑・サーバーの失敗・通信の失敗。頼んだ内容のせいではない。
  return /api error:? \(?5\d\d\b|overloaded|internal server error|connection error|network|ECONN|ETIMEDOUT|ENOTFOUND/iu.test(
    message,
  )
    ? 'claude-unavailable'
    : 'claude-error';
}

/** 子プロセスのプロセスグループ (detached で起動したもの) を止める。 */
function killGroup(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // すでに終わっている。
  }
}

/** 前後の空白と、全体を囲む 1 つのコードブロックだけを外す。 */
export function unwrapJsonText(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/u.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export interface ClaudeSideJudgement {
  /** POST /admin/proposals/:id/side-judgement の本文 (runId を除く)。 */
  body: {
    side: 'claude';
    model: string;
    promptVersion: string;
    e6: {
      verdict: string;
      reason: string;
      evidence: string | null;
      latencyMs: number;
    };
    cx01: AiJudgementResult | null;
  };
}

/** 1 回の実行の時間の上限までの残り。尽きていれば、呼ばずに止める。 */
function remainingFn(
  now: () => number,
  deadline: number,
): () => number | undefined {
  return () => {
    if (deadline === Number.POSITIVE_INFINITY) return undefined;
    const left = deadline - now();
    if (left <= 0) throw new FactoryError('budget-exceeded');
    return left;
  };
}

/** E6 の L3 の判定 (POST /admin/proposals/:id/check の本文)。 */
export interface ClaudeL3Verdict {
  verdict: LocalL3Result['verdict'];
  reason: string;
  evidence: string | null;
  model: string;
  latencyMs: number;
}

/**
 * E6 (注入検査) の L3 を、Claude で 1 回判定する。最終判定は、サーバーと同じ
 * evaluateLocalL3 で決める (サーバーも記録時に同じ計算をする)。
 */
export async function judgeE6WithClaude(
  item: Pick<PendingSideJudgement, 'proposal' | 'signals'>,
  caller: ClaudeCaller,
  now: () => number = Date.now,
  deadline = Number.POSITIVE_INFINITY,
): Promise<{
  l3: ClaudeL3Verdict;
  finalVerdict: 'pass' | 'block_soft' | 'block_card';
}> {
  const remaining = remainingFn(now, deadline);
  const started = now();
  const call = await caller.call(
    buildInjectionJudgePrompt({
      name: item.proposal.name,
      body: item.proposal.body,
      signals: signalLabels(item.signals),
    }),
    E6_SYSTEM_PROMPT,
    remaining(),
  );
  let parsed: Omit<LocalL3Result, 'model' | 'latencyMs'>;
  try {
    parsed = parseL3Judgment(unwrapJsonText(call.text));
  } catch {
    throw new FactoryError('invalid-output');
  }
  const l3: ClaudeL3Verdict = {
    verdict: parsed.verdict,
    reason: parsed.reason,
    evidence: parsed.evidence,
    model: call.model,
    latencyMs: Math.max(0, now() - started),
  };
  const evaluated = evaluateLocalL3(item.signals, l3);
  if (!evaluated) throw new FactoryError('invalid-output');
  return { l3, finalVerdict: evaluated.result.finalVerdict };
}

/**
 * CX-01 (ルールの判定) を、Claude で 1 回判定する。プロンプトは buildCxJudgePrompt で
 * 作り、出力は parseCxJudgeOutput と、サーバーと同じ検査に通す。
 */
export async function judgeCx01WithClaude(
  item: Pick<PendingSideJudgement, 'proposal' | 'signals' | 'existingRules'>,
  caller: ClaudeCaller,
  now: () => number = Date.now,
  deadline = Number.POSITIVE_INFINITY,
): Promise<AiJudgementResult> {
  const remaining = remainingFn(now, deadline);
  const started = now();
  const call = await caller.call(
    buildCxJudgePrompt({
      proposal: item.proposal,
      signals: item.signals,
      // buildCxJudgePrompt が読むのは proposal と existingRules だけ。
      check: null as never,
      existingRules: item.existingRules,
    }),
    CX01_SYSTEM_PROMPT,
    remaining(),
  );
  let cx01: AiJudgementResult;
  try {
    cx01 = parseCxJudgeOutput(unwrapJsonText(call.text), {
      model: call.model,
      latencyMs: Math.max(0, now() - started),
    });
  } catch {
    throw new FactoryError('invalid-output');
  }
  // サーバーと同じ検査に通ることを、記録の前にも確かめる。
  if (!parseAiJudgement(cx01)) throw new FactoryError('invalid-output');
  return cx01;
}

/**
 * 1 件の提案を、E6 → (通過なら) CX-01 の順に審査し、2 ベンダーの審査の脇の記録
 * (side-judgement) の形にする。factory:judge は 2026-12-31 から使わない
 * (Claude の判定を本体の記録に入れる。decision-log G-121)。
 */
export async function judgeWithClaude(
  item: PendingSideJudgement,
  caller: ClaudeCaller,
  now: () => number = Date.now,
  deadline = Number.POSITIVE_INFINITY,
): Promise<ClaudeSideJudgement> {
  const { l3, finalVerdict } = await judgeE6WithClaude(
    item,
    caller,
    now,
    deadline,
  );
  const e6 = {
    verdict: l3.verdict,
    reason: l3.reason,
    evidence: l3.evidence,
    latencyMs: l3.latencyMs,
  };
  if (finalVerdict !== 'pass') {
    return {
      body: {
        side: 'claude',
        model: l3.model,
        promptVersion: CX01_PROMPT_VERSION,
        e6,
        cx01: null,
      },
    };
  }
  const cx01 = await judgeCx01WithClaude(item, caller, now, deadline);
  return {
    body: {
      side: 'claude',
      model: cx01.model,
      promptVersion: CX01_PROMPT_VERSION,
      e6,
      cx01,
    },
  };
}
