import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CLAUDE_ENV_ALLOWLIST,
  ClaudeCliCaller,
  judgeWithClaude,
  unwrapJsonText,
} from './claude-judge.js';
import { confirmationActor, runFactoryConfirm } from './factory-confirm.js';
import { defaultInboxScript, InboxClient } from './factory-io.js';
import {
  acquireLock,
  runFactoryJudge,
  throttleUnconfirmed,
} from './factory-judge.js';
import {
  changedByInboxNormalization,
  planJudgementRequest,
  planSingleJudgementRequest,
  renderJudgementRequest,
  renderSingleJudgementRequest,
  safeToken,
} from './factory-request.js';
import {
  ALL_MARKS,
  cleanupTempDirs,
  confirmationItem,
  cxItem,
  CX_REJECT_OUTPUT,
  e6Item,
  E6_CLEAN_OUTPUT,
  fakeAdmin,
  fakeClaude,
  MARK,
  pendingItem,
  reconciliationDetail,
  storedJudgement,
  tempDir,
  type FakeClaudeMode,
} from './factory-test-helpers.test-support.js';
import { CX01_PROMPT_VERSION } from './judge-prompt.js';

afterEach(() => cleanupTempDirs());

const P1 = '01M8RNMWMYHSGW1YRQWAD82GG3';
const P2 = '01M8RNMWNJSR15TZ0V9XXW7B4Y';
const P3 = '01M8RNMWP0000000000000000A';
const P4 = '01M8RNMWQ0000000000000000B';

function readCalls(recordFile: string): Array<{
  args: string[];
  env: Record<string, string>;
  cwd: string;
  cwdEntries: string[];
  stdin: string;
}> {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as never);
}

function expectNoMarks(text: string): void {
  for (const mark of ALL_MARKS) expect(text).not.toContain(mark);
}

/** 秘密を含む親の環境変数 (子プロセスに渡ってはいけない)。 */
const SECRET_ENV = {
  ADMIN_PIPELINE_TOKEN: 'test-token',
  ADMIN_PIPELINE_JUDGE_TOKEN: 'secret-judge-token',
  ANTHROPIC_API_KEY: 'secret-anthropic',
  CLAUDECODE: '1',
  CLAUDE_CODE_SESSION_ID: 'parent-session',
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
};

function caller(mode: FakeClaudeMode, tmpRoot?: string) {
  const fake = fakeClaude(mode);
  return {
    ...fake,
    caller: new ClaudeCliCaller({
      env: { ...SECRET_ENV, CLAUDE_BIN: fake.bin },
      timeoutMs: 20_000,
      ...(tmpRoot ? { tmpRoot } : {}),
    }),
  };
}

describe('Claude の側の審査: 道具を持たないことを、実行のたびに確かめる(受け入れ条件 1)', () => {
  it('道具も MCP サーバーも 0 個なら、E6 → CX-01 の順に呼び、Codex と同じプロンプトを標準入力で渡す', async () => {
    const tmpRoot = tempDir('claude-root-');
    const { caller: claude, recordFile } = caller('ok', tmpRoot);
    const result = await judgeWithClaude(pendingItem(P1), claude);
    expect(result.body).toMatchObject({
      side: 'claude',
      model: 'claude-opus-5-5',
      promptVersion: CX01_PROMPT_VERSION,
      e6: { verdict: 'clean' },
      cx01: { verdict: 'reject', rejectCategory: 'game_breaking' },
    });
    const calls = readCalls(recordFile);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      // 道具を外す引数。
      expect(call.args[0]).toBe('-p');
      expect(call.args[call.args.indexOf('--tools') + 1]).toBe('');
      expect(call.args).toContain('--strict-mcp-config');
      expect(call.args[call.args.indexOf('--setting-sources') + 1]).toBe('');
      expect(call.args[call.args.indexOf('--permission-mode') + 1]).toBe(
        'dontAsk',
      );
      expect(call.args[call.args.indexOf('--max-turns') + 1]).toBe('1');
      // 提案の本文は引数に入らず、標準入力にだけ入る。
      expect(call.args.join('\n')).not.toContain('MARKBODY');
      expect(call.args.join('\n')).not.toContain('MARKNAME');
      expect(call.stdin).toContain(MARK.body);
      // 受け入れ条件 3: 秘密を渡さない。作業ディレクトリは空の一時ディレクトリ。
      // macOS が子プロセスに足す __CF_USER_TEXT_ENCODING のほかは、許した名前だけ。
      expect(
        Object.keys(call.env).filter(
          (key) =>
            !(CLAUDE_ENV_ALLOWLIST as readonly string[]).includes(key) &&
            key !== '__CF_USER_TEXT_ENCODING',
        ),
      ).toEqual([]);
      expect(JSON.stringify(call.env)).not.toContain('test-token');
      expect(JSON.stringify(call.env)).not.toContain('secret');
      expect(call.env.CLAUDECODE).toBeUndefined();
      expect(call.cwdEntries).toEqual([]);
      expect(call.cwd).toContain('daifugo-claude-judge-');
    }
    // 1 回目は E6 のプロンプト、2 回目は CX-01 のプロンプト。
    expect(calls[0]!.stdin).toContain('<proposal-');
    expect(calls[1]!.stdin).toContain('<proposal-data>');
    // 一時ディレクトリは消す。
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it.each([
    ['tools-present', 'tools-present'],
    ['mcp-present', 'tools-present'],
    ['tool-use', 'tools-present'],
    ['no-init', 'tools-unknown'],
    ['init-without-tools', 'tools-unknown'],
    ['garbage-first-line', 'tools-unknown'],
    ['auth-error', 'claude-auth'],
    ['invalid-output', 'invalid-output'],
  ] as const)('%s の出力なら、その審査を捨てる(%s)', async (mode, kind) => {
    const { caller: claude } = caller(mode);
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).rejects.toMatchObject({ kind });
  });

  it('全体を囲む 1 つのコードブロックだけを外す', async () => {
    expect(unwrapJsonText('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(unwrapJsonText('  {"a":1}\n')).toBe('{"a":1}');
    expect(unwrapJsonText('text ```json\n{}\n```')).toBe(
      'text ```json\n{}\n```',
    );
    const { caller: claude } = caller('fenced');
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).resolves.toMatchObject({ body: { cx01: { verdict: 'reject' } } });
  });

  it('`claude` がなければ claude-missing', async () => {
    const claude = new ClaudeCliCaller({
      env: { PATH: '', CLAUDE_BIN: '/nonexistent/claude' },
    });
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).rejects.toMatchObject({ kind: 'claude-missing' });
  });
});

// ---------------------------------------------------------------------------

function captured() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

/** 窓口の依頼のファイル (本文を含む) を、そのまま読む。 */
function requestFile(inboxDir: string, id: string): string {
  return readFileSync(join(inboxDir, `${id}.md`), 'utf8');
}

function judgeEnv(inbox: string) {
  return {
    ADMIN_PIPELINE_TOKEN: 'test-token',
    DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
    REVIEW_INBOX_DIR: inbox,
  };
}

describe('factory:judge(審査は Claude だけ。G-121)', () => {
  it('審査を待つ提案も、確定を待つ記録も、依頼にしていない照合もなければ、NONE の 1 行だけで、モデルを呼ばない', async () => {
    const inbox = tempDir('inbox-');
    const { fetch } = fakeAdmin();
    const { caller: claude, recordFile } = caller('ok');
    const out = captured();
    const code = await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inbox),
      fetch,
      claude,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(code).toBe(0);
    expect(out.stdout).toBe('NONE\n');
    expect(out.stderr).toBe('');
    expect(readCalls(recordFile)).toEqual([]);
  });

  it('古い順に上限まで、E6 → CX-01 を Claude で審査して本体の記録に入れ、確定を待つ記録を窓口に 1 回だけ依頼する。出力に本文もモデルの文章も出さない', async () => {
    const inboxDir = tempDir('inbox-');
    const { state, fetch } = fakeAdmin({
      screening: [cxItem(P4), cxItem(P2), e6Item(P1), cxItem(P3)],
    });
    const { caller: claude, recordFile } = caller('ok');
    const lockPath = join(tempDir('lock-'), 'lock');
    const out = captured();
    let run = 0;
    const code = await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath,
      createRunId: () => `run-${String(++run)}`,
    });
    expect(out.stderr).toBe('');
    expect(code).toBe(0);
    // P1 は E6 を記録して、通過したので続けて CX-01。P2・P3 は CX-01 だけ。
    expect(state.checkRecords.map((record) => record.proposalId)).toEqual([P1]);
    expect(state.checkRecords[0]!.body).toEqual({
      verdict: 'clean',
      reason: MARK.e6Reason,
      evidence: null,
      model: 'claude-opus-5-5',
      latencyMs: expect.any(Number),
    });
    expect(state.aiRecords.map((record) => record.proposalId)).toEqual([
      P1,
      P2,
      P3,
    ]);
    expect(state.aiRecords[0]!.body).toMatchObject({
      verdict: 'reject',
      model: 'claude-opus-5-5',
      promptVersion: CX01_PROMPT_VERSION,
      runId: 'run-1',
    });
    // 2 ベンダーの審査の脇の記録は使わない。
    expect(state.sideRecords).toEqual([]);
    expect(readCalls(recordFile)).toHaveLength(4);
    const lines = out.stdout.trim().split('\n');
    expect(lines[0]).toBe('JUDGED claude=3 failed=0');
    expect(lines[1]).toBe('REQUESTED 3');
    for (const [index, id] of [P1, P2, P3].entries()) {
      expect(lines[index + 2]).toMatch(
        new RegExp(
          `^${id}\tclaude:recorded\trequest:R-\\d{8}-[0-9a-f]{6}$`,
          'u',
        ),
      );
    }
    expect(lines).toHaveLength(5);
    // 出力には、番号・件数・決まった語だけ。
    expectNoMarks(out.stdout + out.stderr);
    expect(existsSync(lockPath)).toBe(false);

    // 窓口には、判定ごとに 1 件。本文に提案の本文とモデルの文章が引用で載る。
    const inbox = new InboxClient({ dir: inboxDir });
    const requests = await inbox.list();
    expect(requests.map((request) => request.ref).sort()).toEqual([
      'judgement:102',
      'judgement:103',
      'judgement:104',
    ]);
    expect(requests[0]).toMatchObject({
      kind: 'judgement-confirm',
      options: ['confirm'],
    });
    const shown = requestFile(inboxDir, requests[0]!.id);
    expect(shown).not.toContain('Codex の判定');
    for (const line of shown.split('\n')) {
      if (ALL_MARKS.some((mark) => line.includes(mark))) {
        expect(line.startsWith('> ')).toBe(true);
      }
    }

    // 2 回目: 依頼済みの判定は足さない。残りの P4 を審査する。
    const again = captured();
    await runFactoryJudge([], {
      ...again.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath,
    });
    expect(again.stdout.trim().split('\n')).toEqual([
      'JUDGED claude=1 failed=0',
      'REQUESTED 1',
      expect.stringMatching(
        new RegExp(`^${P4}\tclaude:recorded\trequest:R-`, 'u'),
      ),
    ]);
    expect(await inbox.list()).toHaveLength(4);

    // 3 回目: 何もない。
    const third = captured();
    await runFactoryJudge([], {
      ...third.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath,
    });
    expect(third.stdout).toBe('NONE\n');
    expect(await inbox.list()).toHaveLength(4);
  });

  it('E6 で遮断したら CX-01 を呼ばず、遮断の確定を依頼する(L3 の理由と、提案者に見せる文面を載せる)', async () => {
    const inboxDir = tempDir('inbox-');
    const { state, fetch } = fakeAdmin({ screening: [e6Item(P1)] });
    state.checkVerdict = 'block_card';
    const { caller: claude, recordFile } = caller('ok');
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(readCalls(recordFile)).toHaveLength(1);
    expect(state.aiRecords).toEqual([]);
    expect(out.stdout).toMatch(
      new RegExp(
        `^JUDGED claude=1 failed=0\nREQUESTED 1\n${P1}\tclaude:recorded\trequest:R-`,
        'u',
      ),
    );
    const inbox = new InboxClient({ dir: inboxDir });
    const [request] = await inbox.list();
    expect(request).toMatchObject({
      kind: 'judgement-confirm',
      ref: 'check:101',
      options: ['confirm'],
    });
    const body = requestFile(inboxDir, request!.id);
    expect(body).toContain('提案者にイエローカードが出る');
    expect(body).toContain(
      '> 安全上の理由により、この提案は受け付けられませんでした。',
    );
    expect(body).toContain(`> ${MARK.e6Reason}`);
  });

  it('エンジン拡張が要る判定は extension-review(proceed だけ)。要確認は選択肢なし(文章で答える)', async () => {
    const inboxDir = tempDir('inbox-');
    const { fetch } = fakeAdmin({
      screening: [
        confirmationItem(P1, {
          judgement: storedJudgement(201, P1, {
            verdict: 'needs_review',
            extension: true,
          }),
        }),
        confirmationItem(P2, {
          judgement: storedJudgement(202, P2, { verdict: 'needs_review' }),
        }),
      ],
    });
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(out.stdout.split('\n')[1]).toBe('REQUESTED 2');
    const inbox = new InboxClient({ dir: inboxDir });
    const requests = await inbox.list();
    const byRef = new Map(requests.map((request) => [request.ref, request]));
    expect(byRef.get('judgement:201')).toMatchObject({
      kind: 'extension-review',
      options: ['proceed'],
    });
    expect(byRef.get('judgement:202')).toMatchObject({
      kind: 'judgement-confirm',
    });
    expect(byRef.get('judgement:202')!.options ?? []).toEqual([]);
    expect(requestFile(inboxDir, byRef.get('judgement:202')!.id)).toContain(
      '出していない選択肢: `confirm`(判定が要確認などで',
    );
  });

  it('2 ベンダーの照合がある提案(2026-12-31 より前)には、新しい依頼を足さない', async () => {
    const inboxDir = tempDir('inbox-');
    const detail = reconciliationDetail(9, P1, { outcome: 'match_reject' });
    const { fetch } = fakeAdmin({
      details: [detail],
      screening: [
        confirmationItem(P1, { judgement: storedJudgement(91, P1) }),
        confirmationItem(P2, { judgement: storedJudgement(92, P2) }),
      ],
    });
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    const refs = (await new InboxClient({ dir: inboxDir }).list())
      .map((request) => request.ref)
      .sort();
    // P1 は照合の依頼 (まだ出していなければ、これまでどおり出す)。P2 は判定の依頼。
    expect(refs).toEqual(['judgement:92', 'reconciliation:9']);
  });

  it('道具がある、または確かめられない Claude の審査は記録しない。ほかの提案は続ける', async () => {
    for (const mode of ['tools-present', 'no-init', 'mcp-present'] as const) {
      const inboxDir = tempDir('inbox-');
      const { state, fetch } = fakeAdmin({
        screening: [e6Item(P1), cxItem(P2)],
      });
      const { caller: claude, recordFile } = caller(mode);
      const out = captured();
      await runFactoryJudge([], {
        ...out.io,
        env: judgeEnv(inboxDir),
        fetch,
        claude,
        lockPath: join(tempDir('lock-'), 'lock'),
      });
      expect(state.checkRecords).toEqual([]);
      expect(state.aiRecords).toEqual([]);
      // 1 件の失敗で止めず、2 件とも試す。
      expect(readCalls(recordFile)).toHaveLength(2);
      const kind = mode === 'no-init' ? 'tools-unknown' : 'tools-present';
      expect(out.stdout).toBe(
        [
          'JUDGED claude=0 failed=2',
          'REQUESTED 0',
          `${P1}\tclaude:failed(${kind})\trequest:-`,
          `${P2}\tclaude:failed(${kind})\trequest:-`,
          '',
        ].join('\n'),
      );
      expectNoMarks(out.stdout + out.stderr);
    }
  });

  it('モデルの出力が壊れていても、文章を出力に混ぜない', async () => {
    const inboxDir = tempDir('inbox-');
    const { fetch } = fakeAdmin({ screening: [cxItem(P1)] });
    const { caller: claude } = caller('invalid-output');
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(out.stdout).toContain('claude:failed(invalid-output)');
    expectNoMarks(out.stdout + out.stderr);
  });

  it('管理 API のエラーは、状態の番号だけを出す(応答の本文を出さない)', async () => {
    const inboxDir = tempDir('inbox-');
    const { fetch } = fakeAdmin({ failPaths: ['/admin/pipeline/screening'] });
    const out = captured();
    const code = await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(code).toBe(1);
    expect(out.stdout).toBe('');
    expect(out.stderr).toBe('ERROR admin-api-500\n');
  });

  it('ロックを取れなければ NONE。知らない引数、重ねた引数、置き場所のない実行は拒む', async () => {
    const inboxDir = tempDir('inbox-');
    const lockDir = tempDir('lock-');
    const lockPath = join(lockDir, 'lock');
    const release = acquireLock(lockPath, Date.now);
    expect(release).not.toBeNull();
    const { state, fetch } = fakeAdmin({ screening: [cxItem(P1)] });
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      lockPath,
    });
    expect(out.stdout).toBe('NONE\n');
    expect(state.requests).toEqual([]);
    release?.();

    // 止まった実行の残り (いない pid) は取り除く。
    writeFileSync(lockPath, '999999999 1\n');
    expect(acquireLock(lockPath, Date.now)).not.toBeNull();

    for (const argv of [
      ['--base-url', 'http://example.invalid'],
      ['--limit', '2', '--limit', '3'],
      // Codex の側をやめたので、片方を止める引数もない。
      ['--skip-codex'],
      ['--skip-claude'],
      ['--limit', '0'],
      ['extra'],
    ]) {
      const bad = captured();
      expect(
        await runFactoryJudge(argv, {
          ...bad.io,
          env: judgeEnv(inboxDir),
          fetch,
          lockPath: join(tempDir('lock-'), 'lock'),
        }),
      ).toBe(1);
      expect(bad.stderr).toMatch(/^ERROR usage-[a-z-]+\n$/u);
    }
    const none = captured();
    expect(
      await runFactoryJudge([], {
        ...none.io,
        env: { ADMIN_PIPELINE_TOKEN: 'test-token' },
        fetch,
      }),
    ).toBe(1);
    expect(none.stderr).toBe('ERROR config-inbox-dir\n');
  });

  it('current を返さない古い版のサーバーでは、依頼を足さずに止まる', async () => {
    const inboxDir = tempDir('inbox-');
    const detail = reconciliationDetail(1, P1);
    delete detail.current;
    const { fetch } = fakeAdmin({ details: [detail] });
    const out = captured();
    expect(
      await runFactoryJudge([], {
        ...out.io,
        env: judgeEnv(inboxDir),
        fetch,
        lockPath: join(tempDir('lock-'), 'lock'),
      }),
    ).toBe(1);
    expect(out.stderr).toBe('ERROR server-without-current\n');
    expect(await new InboxClient({ dir: inboxDir }).list()).toEqual([]);
  });

  it('Claude の呼び出しも、1 回の実行の時間の上限で縮め、尽きたら呼ばない', async () => {
    const timeouts: Array<number | undefined> = [];
    let clock = 1_000;
    const fake = {
      call: (_prompt: string, system: string, timeoutMs?: number) => {
        timeouts.push(timeoutMs);
        clock += 5_000;
        return Promise.resolve({
          model: 'm',
          text: JSON.stringify(
            system.includes('text classifier')
              ? E6_CLEAN_OUTPUT
              : CX_REJECT_OUTPUT,
          ),
        });
      },
    };
    await expect(
      judgeWithClaude(pendingItem(P1), fake, () => clock, 1_000 + 5_000),
    ).rejects.toMatchObject({ kind: 'budget-exceeded' });
    // E6 は残り 5 秒で呼ぶ。E6 で 5 秒使い切ったので、CX-01 は呼ばない。
    expect(timeouts).toEqual([5_000]);
    timeouts.length = 0;
    clock = 1_000;
    await judgeWithClaude(pendingItem(P1), fake, () => clock, 1_000 + 12_000);
    expect(timeouts).toEqual([12_000, 7_000]);
  });

  it('提案の状態を変える API を呼ばない(記録の入口と record_ai だけ)', async () => {
    const inboxDir = tempDir('inbox-');
    const { state, fetch } = fakeAdmin({ screening: [e6Item(P1)] });
    await runFactoryJudge([], {
      ...captured().io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    const writes = state.requests.filter((request) =>
      request.startsWith('POST'),
    );
    expect(writes).toEqual([
      `POST /admin/proposals/${P1}/check`,
      `POST /admin/proposals/${P1}/judge`,
    ]);
    expect(state.aiRecords).toHaveLength(1);
    expect(state.confirms).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('依頼の中身', () => {
  it('ずれ: 実行できる選択肢だけを出し、外から来た文章は引用にする。見出しに名前を入れない', () => {
    const detail = reconciliationDetail(12, P1);
    const plan = planJudgementRequest(detail);
    expect(plan.kind).toBe('judgement-mismatch');
    expect(plan.options.map((option) => option.choice)).toEqual([
      'as-codex',
      'as-claude',
    ]);
    expect(plan.options[0]!.command).toMatchObject({
      action: 'approve_spec',
      judgementId: 121,
    });
    expect(plan.options[1]!.command).toMatchObject({
      action: 'confirm_rejection',
      judgementId: 121,
      rejectCategory: 'game_breaking',
      rejectSubtype: 'B1',
      reasonForUser: `${MARK.reasonClaude} 利用者向け`,
    });
    const body = renderJudgementRequest(detail, plan);
    const lines = body.split('\n');
    expect(lines[0]).toBe('# 審査の確認: 照合 #12(ずれ)');
    for (const line of lines) {
      if (ALL_MARKS.some((mark) => line.includes(mark))) {
        expect(line.startsWith('> ')).toBe(true);
      }
    }
    expect(body).toContain('> ルールを作りはじめました');
    expect(body).toContain('> 提案の確認がおわりました');
    expect(body).toContain('推奨は書かない');
    expect(body).not.toContain('開発者の答え');
  });

  it('Claude が通すときは as-claude を出さない。E6 の遮断は文面とカードを載せる', () => {
    const detail = reconciliationDetail(3, P1, {
      codexVerdict: 'reject',
      codexE6: 'block_card',
    });
    const plan = planJudgementRequest(detail);
    expect(plan.options.map((option) => option.choice)).toEqual(['as-codex']);
    expect(plan.options[0]!.command).toEqual({
      action: 'confirm_e6_rejection',
      proposalId: P1,
      checkId: 30,
    });
    const body = renderJudgementRequest(detail, plan);
    expect(body).toContain('提案者にイエローカードが出る');
    expect(body).toContain(
      '> 安全上の理由により、この提案は受け付けられませんでした。',
    );
    // Codex が要確認なら as-codex も出せない。
    const review = planJudgementRequest(
      reconciliationDetail(4, P1, { codexVerdict: 'needs_review' }),
    );
    expect(review.options.map((option) => option.choice)).toEqual([
      'as-claude',
    ]);
  });

  it('一致は judgement-confirm、拡張の一致は extension-review(proceed だけ)', () => {
    expect(
      planJudgementRequest(
        reconciliationDetail(5, P1, { outcome: 'match_approve' }),
      ).kind,
    ).toBe('judgement-confirm');
    const extension = planJudgementRequest(
      reconciliationDetail(6, P1, {
        outcome: 'match_extension',
        codexVerdict: 'needs_review',
        extension: true,
      }),
    );
    expect(extension).toMatchObject({
      kind: 'extension-review',
      options: [{ choice: 'proceed', command: null }],
    });
  });
});

// ---------------------------------------------------------------------------

describe('factory:confirm(受け入れ条件 8)', () => {
  async function prepare(
    detail = reconciliationDetail(12, P1),
    answer: { choice?: string; text?: string } | null = { choice: 'as-claude' },
    kind?: string,
  ) {
    const work = tempDir('confirm-');
    const inboxDir = join(work, 'inbox');
    const inbox = new InboxClient({ dir: inboxDir });
    const plan = planJudgementRequest(detail);
    const id = await inbox.add({
      kind: kind ?? plan.kind,
      options: plan.options.map((option) => option.choice),
      ref: `reconciliation:${String(detail.reconciliation.id)}`,
      body: renderJudgementRequest(detail, plan),
    });
    if (answer) {
      // 答えの記録は、窓口の道具そのもので行う (答えのファイルは、テストの一時
      // ディレクトリに置く。本物の /tmp/review-inbox-answers には書かない)。
      const answers = join(work, 'answers');
      mkdirSync(answers);
      let textFile: string | undefined;
      if (answer.text) {
        textFile = join(answers, `${id}.txt`);
        writeFileSync(textFile, answer.text);
      }
      const script = defaultInboxScript();
      const { answerRequest } = (await import(script)) as {
        answerRequest: (
          dir: string,
          id: string,
          answer: { choice?: string; textFile?: string },
          now: Date,
          answerDir: string,
        ) => unknown;
      };
      answerRequest(
        inboxDir,
        id,
        {
          ...(answer.choice ? { choice: answer.choice } : {}),
          ...(textFile ? { textFile } : {}),
        },
        new Date(),
        answers,
      );
    }
    const admin = fakeAdmin({ details: [detail] });
    return { id, inboxDir, ...admin };
  }

  async function confirm(id: string, inboxDir: string, fetch: never) {
    const out = captured();
    const code = await runFactoryConfirm(['--request', id], {
      ...out.io,
      env: {
        ADMIN_PIPELINE_TOKEN: 'test-token',
        DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
        REVIEW_INBOX_DIR: inboxDir,
      },
      fetch,
    });
    return { code, stdout: out.stdout, stderr: out.stderr };
  }

  it('答えの確定の操作を 1 回だけ行い、二度目は何もしない', async () => {
    const { id, inboxDir, state, fetch } = await prepare();
    const first = await confirm(id, inboxDir, fetch as never);
    expect(first).toEqual({
      code: 0,
      stdout: `CONFIRMED ${id} confirm_rejection\n`,
      stderr: '',
    });
    expect(state.confirms).toEqual([
      {
        path: `/admin/proposals/${P1}/judge`,
        body: {
          action: 'confirm_rejection',
          payload: {
            judgementId: 121,
            actor: confirmationActor(id),
            rejectCategory: 'game_breaking',
            rejectSubtype: 'B1',
            reasonForUser: `${MARK.reasonClaude} 利用者向け`,
          },
        },
      },
    ]);
    expect(confirmationActor(id).toLowerCase().startsWith('factory:')).toBe(
      false,
    );
    const second = await confirm(id, inboxDir, fetch as never);
    expect(second.stdout).toBe('NOOP not-screening\n');
    expect(state.confirms).toHaveLength(1);
  });

  it('確定できた答えにだけ、処理した時刻を付ける', async () => {
    const settledAt = async (id: string, dir: string) =>
      (
        (await new InboxClient({ dir }).show(id)) as unknown as {
          settledAt: string | null;
        }
      ).settledAt;
    for (const [status, settled] of [
      ['confirmed', true],
      ['already_confirmed', true],
      ['conflict', false],
    ] as const) {
      const { id, inboxDir, state, fetch } = await prepare();
      state.confirmStatus = status;
      await confirm(id, inboxDir, fetch as never);
      expect(Boolean(await settledAt(id, inboxDir)), status).toBe(settled);
    }
  });

  it('処理した時刻を付けられなくても、確定の結果は変えない', async () => {
    const { id, inboxDir, fetch } = await prepare();
    const inbox = new InboxClient({ dir: inboxDir });
    inbox.settle = () => Promise.resolve(false);
    const out = captured();
    const code = await runFactoryConfirm(['--request', id], {
      ...out.io,
      env: {
        ADMIN_PIPELINE_TOKEN: 'test-token',
        DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
      },
      fetch: fetch as never,
      inbox,
    });
    expect(code).toBe(0);
    expect(out.stdout).toBe(`CONFIRMED ${id} confirm_rejection\n`);
    expect(out.stderr).toBe(`WARN not-settled ${id}\n`);
  });

  it('サーバーがすでに確定済みと返したら NOOP', async () => {
    const { id, inboxDir, state, fetch } = await prepare();
    state.confirmStatus = 'already_confirmed';
    expect((await confirm(id, inboxDir, fetch as never)).stdout).toBe(
      'NOOP already-confirmed\n',
    );
  });

  it('依頼が指す照合が最新でない、提案が審査待ちでない、答えがない、などのときは何もしない', async () => {
    const cases: Array<{
      detail?: ReturnType<typeof reconciliationDetail>;
      answer?: { choice?: string; text?: string } | null;
      kind?: string;
      reason: string;
    }> = [
      {
        detail: reconciliationDetail(12, P1, { current: false }),
        reason: 'stale-reconciliation',
      },
      {
        detail: reconciliationDetail(12, P1, { status: 'implementing' }),
        reason: 'not-screening',
      },
      { answer: null, reason: 'not-answered' },
      { answer: { text: '少し考えたい' }, reason: 'text-only-answer' },
      { kind: 'other', reason: 'not-a-judgement-request' },
      {
        detail: reconciliationDetail(12, P1, {
          outcome: 'match_extension',
          codexVerdict: 'needs_review',
          extension: true,
        }),
        answer: { choice: 'proceed' },
        reason: 'proceed-is-handled-by-design',
      },
    ];
    for (const item of cases) {
      const { id, inboxDir, state, fetch } = await prepare(
        item.detail,
        item.answer === undefined ? { choice: 'as-claude' } : item.answer,
        item.kind,
      );
      const result = await confirm(id, inboxDir, fetch as never);
      expect(result).toEqual({
        code: 0,
        stdout: `NOOP ${item.reason}\n`,
        stderr: '',
      });
      expect(state.confirms).toEqual([]);
    }
  });

  it('依頼のあとで照合の中身が変わり、答えの選択肢を実行できなくなったら何もしない', async () => {
    const { id, inboxDir, state, fetch } = await prepare();
    // Claude の判定が通すに変わった (ありえない想定だが、計算し直すことを確かめる)。
    const detail = state.details[0]!;
    detail.claude.judgement!.cx01!.verdict = 'approve';
    expect((await confirm(id, inboxDir, fetch as never)).stdout).toBe(
      'NOOP choice-not-executable\n',
    );
    expect(state.confirms).toEqual([]);
  });

  it('id で引けない古い版のサーバー(別の照合を返す、current がない)では確定しない', async () => {
    const { id, inboxDir, state, fetch } = await prepare();
    // ?id= を無視して、新しい別の照合を返すサーバー。
    const other = reconciliationDetail(99, P2);
    const ignoringId: typeof fetch = (url, init) =>
      url.pathname === '/admin/pipeline/reconciliations'
        ? Promise.resolve({
            status: 200,
            ok: true,
            text: () => Promise.resolve(JSON.stringify({ items: [other] })),
          })
        : fetch(url, init);
    expect((await confirm(id, inboxDir, ignoringId as never)).stdout).toBe(
      'NOOP reconciliation-missing\n',
    );
    delete state.details[0]!.current;
    expect(await confirm(id, inboxDir, fetch as never)).toEqual({
      code: 1,
      stdout: '',
      stderr: 'ERROR server-without-current\n',
    });
    expect(state.confirms).toEqual([]);
  });

  it('番号の形が違う、引数を重ねる、知らない引数は拒む', async () => {
    const inboxDir = tempDir('confirm-');
    for (const argv of [
      ['--request', '../x'],
      ['--request', 'R-20261202-abcdef', '--request', 'R-20261202-abcdef'],
      ['--request', 'R-20261202-abcdef', '--base-url', 'http://x'],
      [],
    ]) {
      const out = captured();
      const code = await runFactoryConfirm(argv, {
        ...out.io,
        env: {
          ADMIN_PIPELINE_TOKEN: 'test-token',
          // 工場の入口は、宛先がなければ config-admin-url で止まる (承認の連鎖の M-2)。
          DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
          REVIEW_INBOX_DIR: inboxDir,
        },
        fetch: fakeAdmin().fetch,
      });
      expect(code).toBe(1);
      expect(out.stderr).toMatch(/^ERROR usage-[a-z-]+\n$/u);
    }
  });
});

describe('依頼に出す、審査した AI の名前', () => {
  const render = (item: ReturnType<typeof confirmationItem>) =>
    renderSingleJudgementRequest(
      item as never,
      planSingleJudgementRequest(item as never),
    );

  it('手動の Codex の judge が残した判定は、Claude ではなく Codex の判定と書く', () => {
    const judgement = storedJudgement(105, P1, { verdict: 'approve' });
    const claude = render(
      confirmationItem(P1, {
        judgement: { ...judgement, model: 'claude-opus-5-5' },
      }),
    );
    expect(claude).toContain('# 審査の確認: 判定 #105(Claude: 通す)');
    const codex = render(
      confirmationItem(P1, {
        judgement: { ...judgement, model: 'gpt-5.6-sol' },
      }),
    );
    expect(codex).toContain('# 審査の確認: 判定 #105(Codex: 通す)');
    expect(codex).toContain('SPEC は Codex が書いたもの');
    expect(codex).not.toContain('Claude');
  });

  it('E6 の遮断は、この実行で審査していなければ、どの AI かを書かない', () => {
    const body = render(
      confirmationItem(P1, { checkId: 44, finalVerdict: 'block_card' }),
    );
    expect(body).toContain('(AI: E6(注入検査)で遮断、カードあり)');
    expect(body).not.toContain('Claude');
  });
});

describe('factory:confirm: Claude だけの審査の依頼(G-121)', () => {
  async function prepareSingle(
    item: ReturnType<typeof confirmationItem>,
    answer: { choice?: string; text?: string } | null = { choice: 'confirm' },
  ) {
    const work = tempDir('confirm-single-');
    const inboxDir = join(work, 'inbox');
    mkdirSync(inboxDir);
    const inbox = new InboxClient({ dir: inboxDir });
    const listed = item as never;
    const plan = planSingleJudgementRequest(listed);
    const id = await inbox.add({
      kind: plan.kind,
      options: plan.options.map((option) => option.choice),
      ref: plan.ref,
      body: renderSingleJudgementRequest(listed, plan),
    });
    if (answer) {
      const answers = join(work, 'answers');
      mkdirSync(answers);
      let textFile: string | undefined;
      if (answer.text) {
        textFile = join(answers, `${id}.txt`);
        writeFileSync(textFile, answer.text);
      }
      const { answerRequest } = (await import(defaultInboxScript())) as {
        answerRequest: (
          dir: string,
          id: string,
          answer: { choice?: string; textFile?: string },
          now: Date,
          answerDir: string,
        ) => unknown;
      };
      answerRequest(
        inboxDir,
        id,
        {
          ...(answer.choice ? { choice: answer.choice } : {}),
          ...(textFile ? { textFile } : {}),
        },
        new Date(),
        answers,
      );
    }
    return { id, inboxDir, ...fakeAdmin({ screening: [item] }) };
  }

  async function confirmSingle(id: string, inboxDir: string, fetch: never) {
    const out = captured();
    const code = await runFactoryConfirm(['--request', id], {
      ...out.io,
      env: {
        ADMIN_PIPELINE_TOKEN: 'test-token',
        DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
        REVIEW_INBOX_DIR: inboxDir,
      },
      fetch,
    });
    return { code, stdout: out.stdout, stderr: out.stderr };
  }

  it('却下の判定を、その判定の番号で 1 回だけ確定し、二度目は何もしない', async () => {
    const { id, inboxDir, state, fetch } = await prepareSingle(
      confirmationItem(P1, { judgement: storedJudgement(105, P1) }),
    );
    expect(await confirmSingle(id, inboxDir, fetch as never)).toEqual({
      code: 0,
      stdout: `CONFIRMED ${id} confirm_rejection\n`,
      stderr: '',
    });
    expect(state.confirms).toEqual([
      {
        path: `/admin/proposals/${P1}/judge`,
        body: {
          action: 'confirm_rejection',
          payload: { judgementId: 105, actor: confirmationActor(id) },
        },
      },
    ]);
    expect((await confirmSingle(id, inboxDir, fetch as never)).stdout).toBe(
      'NOOP not-pending\n',
    );
    expect(state.confirms).toHaveLength(1);
  });

  it('通す判定は、Claude の SPEC で approve_spec。E6 の遮断は confirm_e6_rejection', async () => {
    const approve = await prepareSingle(
      confirmationItem(P1, {
        judgement: storedJudgement(106, P1, { verdict: 'approve' }),
      }),
    );
    expect(
      (
        await confirmSingle(
          approve.id,
          approve.inboxDir,
          approve.fetch as never,
        )
      ).stdout,
    ).toBe(`CONFIRMED ${approve.id} approve_spec\n`);
    expect(approve.state.confirms[0]).toMatchObject({
      path: `/admin/proposals/${P1}/approve-spec`,
    });
    const blocked = await prepareSingle(
      confirmationItem(P2, { checkId: 44, finalVerdict: 'block_soft' }),
    );
    expect(
      (
        await confirmSingle(
          blocked.id,
          blocked.inboxDir,
          blocked.fetch as never,
        )
      ).stdout,
    ).toBe(`CONFIRMED ${blocked.id} confirm_e6_rejection\n`);
  });

  it('記録がもう確定を待っていない(審査がやり直された)、文章だけ、proceed のときは何もしない', async () => {
    const redone = await prepareSingle(
      confirmationItem(P1, { judgement: storedJudgement(105, P1) }),
    );
    // 審査がやり直され、確定を待つのは新しい判定 (107) になった。
    redone.state.screening = [
      confirmationItem(P1, { judgement: storedJudgement(107, P1) }),
    ];
    expect(
      (await confirmSingle(redone.id, redone.inboxDir, redone.fetch as never))
        .stdout,
    ).toBe('NOOP not-pending\n');
    const text = await prepareSingle(
      confirmationItem(P1, { judgement: storedJudgement(105, P1) }),
      { text: '少し考えたい' },
    );
    expect(
      (await confirmSingle(text.id, text.inboxDir, text.fetch as never)).stdout,
    ).toBe('NOOP text-only-answer\n');
    const extension = await prepareSingle(
      confirmationItem(P1, {
        judgement: storedJudgement(108, P1, {
          verdict: 'needs_review',
          extension: true,
        }),
      }),
      { choice: 'proceed' },
    );
    expect(
      (
        await confirmSingle(
          extension.id,
          extension.inboxDir,
          extension.fetch as never,
        )
      ).stdout,
    ).toBe('NOOP proceed-is-handled-by-design\n');
    for (const admin of [redone, text, extension]) {
      expect(admin.state.confirms).toEqual([]);
    }
  });

  it('答えたのに確定されていない依頼は、factory:judge が UNCONFIRMED で知らせる', async () => {
    const item = confirmationItem(P1, { judgement: storedJudgement(105, P1) });
    const { id, inboxDir, fetch } = await prepareSingle(item);
    const out = captured();
    await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(out.stdout).toBe(`UNCONFIRMED ${id}\n`);
  });
});

// ---------------------------------------------------------------------------
// 完了レビューへの対応

describe('I-1: 答えたのに確定されていない依頼を、UNCONFIRMED で知らせる', () => {
  async function answered(
    inboxDir: string,
    detail: ReturnType<typeof reconciliationDetail>,
    answer: { choice?: string; text?: string },
  ) {
    const inbox = new InboxClient({ dir: inboxDir });
    const plan = planJudgementRequest(detail);
    const id = await inbox.add({
      kind: plan.kind,
      options: plan.options.map((option) => option.choice),
      ref: `reconciliation:${String(detail.reconciliation.id)}`,
      body: renderJudgementRequest(detail, plan),
    });
    const answers = tempDir('answers-');
    let textFile: string | undefined;
    if (answer.text) {
      textFile = join(answers, `${id}.txt`);
      writeFileSync(textFile, answer.text);
    }
    const { answerRequest } = (await import(defaultInboxScript())) as {
      answerRequest: (
        dir: string,
        id: string,
        answer: { choice?: string; textFile?: string },
        now: Date,
        answerDir: string,
      ) => unknown;
    };
    answerRequest(
      inboxDir,
      id,
      {
        ...(answer.choice ? { choice: answer.choice } : {}),
        ...(textFile ? { textFile } : {}),
      },
      new Date(),
      answers,
    );
    return id;
  }

  it('選択肢で答えた依頼の照合がまだいまのものなら、24 時間に 1 回 UNCONFIRMED を出す。文章だけ・proceed・古い照合は出さない', async () => {
    const inboxDir = tempDir('inbox-');
    const pending = reconciliationDetail(1, P1);
    const textOnly = reconciliationDetail(2, P2);
    const extension = reconciliationDetail(3, P3, {
      outcome: 'match_extension',
      codexVerdict: 'needs_review',
      extension: true,
    });
    const stale = reconciliationDetail(4, P4, { current: false });
    const id = await answered(inboxDir, pending, { choice: 'as-claude' });
    await answered(inboxDir, textOnly, { text: 'あとで考える' });
    await answered(inboxDir, extension, { choice: 'proceed' });
    await answered(inboxDir, stale, { choice: 'as-codex' });
    const { state, fetch } = fakeAdmin({
      details: [pending, textOnly, extension, stale],
    });
    const lockDir = tempDir('lock-');
    let clock = Date.now();
    const run = async () => {
      const out = captured();
      const code = await runFactoryJudge([], {
        ...out.io,
        env: judgeEnv(inboxDir),
        fetch,
        lockPath: join(lockDir, 'lock'),
        now: () => clock,
      });
      return { code, stdout: out.stdout, stderr: out.stderr };
    };
    expect(await run()).toEqual({
      code: 0,
      stdout: `UNCONFIRMED ${id}\n`,
      stderr: '',
    });
    // 30 分後: 同じものは出さない。
    clock += 30 * 60 * 1000;
    expect((await run()).stdout).toBe('NONE\n');
    // 24 時間後: もう一度出す。
    clock += 24 * 60 * 60 * 1000;
    expect((await run()).stdout).toBe(`UNCONFIRMED ${id}\n`);
    // 知らせるだけで、確定はしない。
    expect(state.confirms).toEqual([]);
  });
});

describe('M-2・M-5: init の skill・コマンド・プラグインと、tool_result も確かめる', () => {
  it.each([
    ['user-plugin', 'tools-present'],
    ['skills-present', 'tools-present'],
    ['slash-present', 'tools-present'],
    ['tool-result', 'tools-present'],
  ] as const)('%s なら捨てる(%s)', async (mode, kind) => {
    const { caller: claude } = caller(mode);
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).rejects.toMatchObject({ kind });
  });

  it('組み込みのプラグインだけなら通す。--restricted を渡し、--bare は渡さない', async () => {
    const { caller: claude, recordFile } = caller('builtin-plugins');
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).resolves.toMatchObject({ body: { cx01: { verdict: 'reject' } } });
    expect(readCalls(recordFile)[0]!.args).toContain('--restricted');
    expect(readCalls(recordFile)[0]!.args).not.toContain('--bare');
  });
});

describe('M-3: モデル名と版は、決まった形でなければ伏せる', () => {
  it('形の合わないモデル名は、記録に使わない', async () => {
    const { caller: claude } = caller('odd-model');
    const result = await judgeWithClaude(pendingItem(P1), claude);
    expect(result.body.model).toBe('opus');
    expect(JSON.stringify(result.body)).not.toContain('MARKMODEL');
    // 環境変数の形の合わないモデル名も、引数に渡さない。
    const { bin, recordFile } = fakeClaude('ok');
    const odd = new ClaudeCliCaller({
      env: {
        PATH: process.env.PATH ?? '',
        CLAUDE_BIN: bin,
        CLAUDE_JUDGE_MODEL: 'opus --tools Bash',
      },
    });
    await judgeWithClaude(pendingItem(P1), odd);
    const args = readCalls(recordFile)[0]!.args;
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
  });

  it('依頼の本文の、引用の外に入る値を伏せる', () => {
    expect(safeToken('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(safeToken('cx01-v21')).toBe('cx01-v21');
    expect(safeToken('opus\n# 開発者の答え')).toBe(
      '(形の合わない値のため伏せた)',
    );
    const detail = reconciliationDetail(1, P1);
    detail.claude.judgement!.model = `${MARK.reasonClaude} 名前`;
    detail.reconciliation.promptVersion = `${MARK.reasonCodex}\n# 見出し`;
    const body = renderJudgementRequest(detail, planJudgementRequest(detail));
    for (const line of body.split('\n')) {
      if (ALL_MARKS.some((mark) => line.includes(mark))) {
        expect(line.startsWith('> ')).toBe(true);
      }
    }
  });
});

describe('M-4: 止めるときは、孫プロセスごと止める', () => {
  it('時間切れで、claude が起動した孫プロセスも止まる', async () => {
    const { bin, recordFile } = fakeClaude('grandchild-hang');
    const claude = new ClaudeCliCaller({
      env: { PATH: process.env.PATH ?? '', CLAUDE_BIN: bin },
      timeoutMs: 1_500,
    });
    await expect(
      judgeWithClaude(pendingItem(P1), claude),
    ).rejects.toMatchObject({ kind: 'claude-timeout' });
    const pid = Number(readFileSync(`${recordFile}.grandchild`, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('M-6: 置き場所は、すでにある通常のディレクトリだけ', () => {
  it('ない・シンボリックリンク・下位の新しいパスは拒み、作らない', async () => {
    const base = tempDir('inbox-base-');
    const real = join(base, 'inbox');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    const { fetch } = fakeAdmin();
    for (const dir of [
      `${join(real, 'hidden', 'deeper')}/`,
      join(base, 'missing'),
      link,
      `${real}/../inbox`,
    ]) {
      const out = captured();
      expect(
        await runFactoryJudge(['--inbox-dir', dir], {
          ...out.io,
          env: { ADMIN_PIPELINE_TOKEN: 'test-token' },
          fetch,
          lockPath: join(tempDir('lock-'), 'lock'),
        }),
      ).toBe(1);
      expect(out.stderr).toBe('ERROR config-inbox-dir\n');
    }
    expect(existsSync(join(real, 'hidden'))).toBe(false);
    const out = captured();
    expect(
      await runFactoryConfirm(
        [
          '--request',
          'R-20261202-abcdef',
          '--inbox-dir',
          `${join(real, 'x')}/`,
        ],
        {
          ...out.io,
          env: { ADMIN_PIPELINE_TOKEN: 'test-token' },
          fetch,
        },
      ),
    ).toBe(1);
    expect(out.stderr).toBe('ERROR config-inbox-dir\n');
    expect(existsSync(join(real, 'x'))).toBe(false);
  });
});

describe('M-7: 提案者に届く文面が見えない文字を含むなら、その選択肢を出さない', () => {
  it('窓口の正規化で変わる文を見分け、選択肢を外して理由を本文に書く', () => {
    expect(changedByInboxNormalization('ふつうの文。\n2 行目\tタブ')).toBe(
      false,
    );
    expect(changedByInboxNormalization('見えない​文字')).toBe(true);
    expect(changedByInboxNormalization('向き‮の制御')).toBe(true);
    expect(changedByInboxNormalization('改行\r\nの形')).toBe(true);
    const detail = reconciliationDetail(1, P1);
    detail.claude.judgement!.cx01!.reasonForUser = '見えない​文字';
    const plan = planJudgementRequest(detail);
    expect(plan.options.map((option) => option.choice)).toEqual(['as-codex']);
    expect(plan.hiddenForInvisible).toEqual(['as-claude']);
    expect(renderJudgementRequest(detail, plan)).toContain(
      '`as-claude`(見えない文字を含むため、この選択肢は出していない',
    );
  });

  it('factory:judge 経由でも、Claude の理由に見えない文字があれば confirm を出さない', async () => {
    const inboxDir = tempDir('inbox-');
    const { fetch } = fakeAdmin({ screening: [cxItem(P1)] });
    const { caller: claude } = caller('invisible-reason');
    await runFactoryJudge([], {
      ...captured().io,
      env: judgeEnv(inboxDir),
      fetch,
      claude,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    const inbox = new InboxClient({ dir: inboxDir });
    const [request] = await inbox.list();
    expect(request?.options ?? []).toEqual([]);
    expect(requestFile(inboxDir, request!.id)).toContain(
      '出していない選択肢: `confirm`(提案者に届く文面に見えない文字があり',
    );
  });
});

describe('再レビューへの対応', () => {
  function zeroWidthNameE6Block() {
    // 名前にゼロ幅文字があり、L0 で遮断された提案 (Codex も Claude も E6 で遮断)。
    const detail = reconciliationDetail(7, P1, { codexE6: 'block_card' });
    detail.proposal!.name = '見えない​名前';
    detail.codex.check!.finalVerdict = 'block_soft';
    detail.codex.e6 = {
      ...detail.codex.e6!,
      finalVerdict: 'block_soft',
      blockedBy: 'layer0',
      llmVerdict: 'clean',
      llmEvidence: null,
      llmEvidenceVerified: false,
      rejectionWording:
        'この提案は受け付けられませんでした。入力し直して再提案できます。',
    };
    return detail;
  }

  it('N-1: 提案の名前の見えない文字では、選択肢を消さない(E6 の L0 の遮断で as-codex が残る)', () => {
    const detail = zeroWidthNameE6Block();
    const plan = planJudgementRequest(detail);
    expect(plan.hiddenForInvisible).toEqual([]);
    expect(plan.options.map((option) => option.choice)).toEqual(['as-codex']);
    expect(plan.options[0]!.command).toMatchObject({
      action: 'confirm_e6_rejection',
      checkId: 70,
    });
  });

  it('N-1: factory:confirm も同じ計算で、その選択肢を確定する', async () => {
    const detail = zeroWidthNameE6Block();
    const work = tempDir('confirm-n1-');
    const inboxDir = join(work, 'inbox');
    mkdirSync(inboxDir);
    const inbox = new InboxClient({ dir: inboxDir });
    const plan = planJudgementRequest(detail);
    const id = await inbox.add({
      kind: plan.kind,
      options: plan.options.map((option) => option.choice),
      ref: 'reconciliation:7',
      body: renderJudgementRequest(detail, plan),
    });
    const { answerRequest } = (await import(defaultInboxScript())) as {
      answerRequest: (
        dir: string,
        id: string,
        answer: { choice?: string },
        now: Date,
        answerDir: string,
      ) => unknown;
    };
    answerRequest(inboxDir, id, { choice: 'as-codex' }, new Date(), work);
    const { state, fetch } = fakeAdmin({ details: [detail] });
    const out = captured();
    const code = await runFactoryConfirm(['--request', id], {
      ...out.io,
      env: {
        ADMIN_PIPELINE_TOKEN: 'test-token',
        DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
        REVIEW_INBOX_DIR: inboxDir,
      },
      fetch,
    });
    expect(code).toBe(0);
    expect(out.stdout).toBe(`CONFIRMED ${id} confirm_e6_rejection\n`);
    expect(state.confirms).toHaveLength(1);
  });

  it('N-3: 印の時刻がいまより先なら、知らせる側に倒す', () => {
    const path = join(tempDir('notices-'), 'notices.json');
    const id = 'R-20261202-abcdef';
    const now = 1_000_000;
    writeFileSync(path, JSON.stringify({ [id]: now + 60_000 }));
    expect(throttleUnconfirmed([id], path, () => now)).toEqual([id]);
    // 知らせたあとは、いまの時刻が印になり、すぐには出さない。
    expect(throttleUnconfirmed([id], path, () => now + 1)).toEqual([]);
  });
});

describe('M-8: 照合の一覧の失敗でも、記録した結果の行を出す', () => {
  it('結果の行を出してから ERROR を出す', async () => {
    const inboxDir = tempDir('inbox-');
    const { state, fetch } = fakeAdmin({
      screening: [cxItem(P1)],
      failPaths: ['/admin/pipeline/reconciliations'],
    });
    const out = captured();
    const code = await runFactoryJudge([], {
      ...out.io,
      env: judgeEnv(inboxDir),
      fetch,
      claude: caller('ok').caller,
      lockPath: join(tempDir('lock-'), 'lock'),
    });
    expect(code).toBe(1);
    expect(state.aiRecords).toHaveLength(1);
    expect(out.stdout).toBe(
      `JUDGED claude=1 failed=0\nREQUESTED 0\n${P1}\tclaude:recorded\trequest:-\n`,
    );
    expect(out.stderr).toBe('ERROR admin-api-500\n');
    expectNoMarks(out.stdout + out.stderr);
  });
});

describe('M-1: 2 つの入口では、build の出力と .env.local の注意を出さない', () => {
  it('run-cli.mjs が、2 つの入口だけを静かに起動する', () => {
    const runner = readFileSync(
      new URL('../scripts/run-cli.mjs', import.meta.url),
      'utf8',
    );
    expect(runner).toContain("'dist/factory-judge-cli.js'");
    expect(runner).toContain("'dist/factory-confirm-cli.js'");
    expect(runner).toContain("stdio: 'ignore'");
    expect(runner).toContain('ERROR build-failed');
    // ほかの入口は、これまでどおり。
    expect(runner).toContain("'--env-file-if-exists=../../.env.local'");
  });
});
