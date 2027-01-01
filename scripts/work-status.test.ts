import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseRequest } from './decision-inbox-app/model.js';
import { evaluate, main, parseTicket, setFields } from './work-status.mjs';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2027-01-01T04:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const LONG_AGO = '2026-12-03T04:00:00.000Z';

const dirs: string[] = [];
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'work-status-')));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

type Fields = Record<string, string>;

const ticket = (id: string, fields: Fields = {}, title = id) =>
  parseTicket(
    `---\n${Object.entries({
      status: 'ready',
      created: '2027-01-01',
      updated_at: ago(0.1),
      ...fields,
    })
      .map(([k, v]) => `${k}: ${v}`)
      .join(
        '\n',
      )}\n---\n\n# ${title}\n\n## なぜ止まると困るか\n\n困る\n\n## 次の一手\n\n続ける\n\n## 終わりの条件\n\n済む\n`,
    id,
  );

const request = (id: string, fields: Fields, body = '# 題名\n') =>
  parseRequest(
    `---\n${Object.entries({
      id,
      kind: 'other',
      status: 'answered',
      created: LONG_AGO,
      ...fields,
    })
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')}\n---\n${body}`,
  );

const row = (number: number, name: string, fields = {}) => ({
  number,
  proposalId: `P${number}`,
  name,
  body: '',
  status: 'implementing',
  phase: 'queued',
  jobId: number,
  pr: null,
  createdAt: LONG_AGO,
  statusChangedAt: LONG_AGO,
  jobUpdatedAt: LONG_AGO,
  reconciliationIds: [] as number[],
  checkIds: [],
  judgementIds: [],
  latestOutcome: null,
  ...fields,
});

const judge = (input: Record<string, unknown>) => {
  const result = evaluate({
    requests: [],
    tickets: [],
    worktrees: [],
    rows: [],
    now: NOW,
    ...input,
  });
  const works = Object.fromEntries(
    result.works.map((w: { key: string }) => [w.key, w]),
  ) as Record<string, Record<string, unknown>>;
  return { works, rules: result.rules as Record<string, never> };
};

const worktree = (path: string, hours: number, fields = {}) => ({
  path,
  branch: path.slice(1),
  ahead: 1,
  dirty: 2,
  lastMoved: NOW - hours * HOUR,
  ...fields,
});

describe('答えの記録', () => {
  const answered = (hours: number, fields: Fields = {}) =>
    request('R-20270101-aaaaaa', { answered_at: ago(hours), ...fields });
  const key = 'answer:R-20270101-aaaaaa';

  it('処理されないまま 1 時間たつと、止まっていると出す', () => {
    expect(judge({ requests: [answered(0.9)] }).works[key]?.state).toBe(
      'active',
    );
    expect(judge({ requests: [answered(1)] }).works[key]).toMatchObject({
      state: 'stalled',
      reason: '答えたが、始まっていない',
    });
  });

  it('処理した記録か、作業票があれば出さない', () => {
    expect(
      judge({ requests: [answered(9, { settled_at: ago(8) })] }).works,
    ).toEqual({});
    const tickets = [ticket('003-a', { source: 'R-20270101-aaaaaa' })];
    expect(
      judge({ requests: [answered(9)], tickets }).works[key],
    ).toBeUndefined();
  });

  it('答えより前に閉じた作業票は、その答えを扱ったことにしない', () => {
    const tickets = [
      ticket('003-a', {
        status: 'done',
        source: 'R-20270101-aaaaaa',
        created: '2026-12-01',
      }),
    ];
    expect(judge({ requests: [answered(9)], tickets }).works[key]?.state).toBe(
      'stalled',
    );
  });
});

describe('作業票', () => {
  it('引き取られたあと 24 時間動きがなければ、途中で止まっている', () => {
    const claimed = (hours: number) =>
      judge({
        tickets: [
          ticket('003-a', { status: 'claimed', updated_at: ago(hours) }),
        ],
      }).works['ticket:003-a'];
    expect(claimed(23.9)?.state).toBe('active');
    expect(claimed(24)).toMatchObject({
      state: 'stalled',
      reason: '途中で止まっている',
      claimable: true,
    });
  });

  it('branch か worktree が動いていれば、作業票が古くても動いている', () => {
    const tickets = [
      ticket('003-a', { status: 'claimed', updated_at: ago(99), branch: 'b' }),
    ];
    expect(
      judge({ tickets, branches: { b: { lastMoved: NOW - HOUR } } }).works[
        'ticket:003-a'
      ]?.state,
    ).toBe('active');
    expect(
      judge({ tickets, worktrees: [worktree('/b', 1)] }).works['ticket:003-a']
        ?.state,
    ).toBe('active');
  });

  it('きょう作った作業票でも、途中の成果が古ければ、その時刻から止まっている', () => {
    const { works } = judge({
      tickets: [ticket('003-a', { worktree: '/w' })],
      worktrees: [worktree('/w', 700)],
    });
    expect(works['ticket:003-a']).toMatchObject({
      state: 'stalled',
      reason: '途中で止まっている',
      since: ago(700),
      claimable: true,
    });
    // 作業票に書かれた worktree は、担当のわからない変更にしない。
    expect(works['worktree:/w']).toBeUndefined();
  });

  it('引き取られていなくても、途中の成果が 24 時間以内に動いていれば動いている。手を離したあとなら始められる', () => {
    const state = (fields: Fields) =>
      judge({
        tickets: [ticket('003-a', { worktree: '/w', ...fields })],
        worktrees: [worktree('/w', 2)],
      }).works['ticket:003-a']?.state;
    expect(state({})).toBe('active');
    expect(state({ released_at: ago(1) })).toBe('stalled');
  });

  it('worktree の git を読めないときは、動いているかわからないので、引き取らせない', () => {
    const { works } = judge({
      tickets: [ticket('003-a', { worktree: '/w' })],
      worktrees: [worktree('/w', 0, { error: true, lastMoved: 0 })],
    });
    expect(works['ticket:003-a']).toMatchObject({
      state: 'stalled',
      reason: '途中の成果がある worktree の git を読めない',
      claimable: false,
    });
  });

  it('引き取られた作業は、main に入った commit も動いた証拠にする', () => {
    const state = (fields: Fields) =>
      judge({
        tickets: [
          ticket('003-a', { worktree: '/w', updated_at: ago(99), ...fields }),
        ],
        worktrees: [
          worktree('/w', 0, { lastMoved: 0, lastCommit: NOW - HOUR }),
        ],
      }).works['ticket:003-a']?.state;
    expect(state({ status: 'claimed' })).toBe('active');
    expect(state({})).toBe('stalled');
  });

  it('日本時間の午前に作った作業票の「いつから」は、未来にならない', () => {
    const now = Date.parse('2027-01-01T01:00:00+09:00');
    const at = new Date(now).toISOString();
    const { works } = judge({
      tickets: [ticket('003-a', { updated_at: at })],
      now,
    });
    expect(works['ticket:003-a']?.since).toBe('2026-12-31T15:00:00.000Z');
  });

  it('答えを待つだけの作業票があっても、閉じたあとでも、処理されていない答えは隠さない', () => {
    const requests = [request('R-20270101-aaaaaa', { answered_at: ago(3) })];
    const answer = (...tickets: unknown[]) =>
      judge({ requests, tickets }).works['answer:R-20270101-aaaaaa']?.state;
    const other = ticket('004-b', { status: 'claimed' });
    const both = (fields: Fields = {}) =>
      ticket('003-a', { blocked_by: 'R-20270101-aaaaaa,004-b', ...fields });
    expect(answer(both(), other)).toBe('stalled');
    expect(
      answer(both({ status: 'done' }), ticket('004-b', { status: 'done' })),
    ).toBe('stalled');
  });

  it('未来の時刻は、動いた証拠にしない', () => {
    expect(
      judge({
        tickets: [ticket('003-a', { status: 'claimed', updated_at: ago(-48) })],
      }).works['ticket:003-a']?.state,
    ).toBe('stalled');
  });

  it('待つ相手が終わると、始められるに変わる', () => {
    const waiting = ticket('004-b', { blocked_by: '003-a' });
    const before = judge({ tickets: [ticket('003-a'), waiting] }).works;
    expect(before['ticket:004-b']).toMatchObject({
      state: 'waiting',
      root: 'ticket:003-a',
    });
    expect(before['ticket:003-a']?.blocks).toEqual(['004-b']);
    for (const status of ['done', 'dropped']) {
      const after = judge({ tickets: [ticket('003-a', { status }), waiting] });
      expect(after.works['ticket:004-b']).toMatchObject({
        state: 'stalled',
        reason: '始められる',
      });
    }
  });

  it('開発者の答えを待つ作業は、止まっていると数えない', () => {
    const tickets = [ticket('003-a', { blocked_by: 'R-20270101-aaaaaa' })];
    const ask = (status: string) => [
      request('R-20270101-aaaaaa', {
        status,
        ...(status === 'answered'
          ? { answered_at: ago(3), settled_at: ago(3) }
          : {}),
      }),
    ];
    expect(
      judge({ tickets, requests: ask('presented') }).works['ticket:003-a'],
    ).toMatchObject({ state: 'waiting', root: null });
    expect(
      judge({ tickets, requests: ask('answered') }).works['ticket:003-a']
        ?.state,
    ).toBe('stalled');
  });

  it('順番待ちは、いちばん元の止まっている作業を示す', () => {
    const { works } = judge({
      tickets: [
        ticket('003-a'),
        ticket('004-b', { blocked_by: '003-a' }),
        ticket('005-c', { blocked_by: '004-b' }),
      ],
    });
    expect(works['ticket:005-c']?.root).toBe('ticket:003-a');
  });

  it('待つ相手がない、互いに待つ、形が崩れている作業票は、隠さずに出し、引き取らせない', () => {
    const { works } = judge({
      tickets: [
        ticket('003-a', { blocked_by: '009-none' }),
        ticket('004-b', { blocked_by: '005-c' }),
        ticket('005-c', { blocked_by: '004-b' }),
        ticket('006-d', { status: 'weird' }),
        { ...parseTicket('本文だけ', '007-e'), updatedAt: NOW },
      ],
    });
    for (const id of ['003-a', '004-b', '005-c', '006-d', '007-e']) {
      expect(works[`ticket:${id}`], id).toMatchObject({
        state: 'stalled',
        claimable: false,
      });
    }
  });
});

describe('担当のわからない変更', () => {
  it('main に入っていない変更が 24 時間動いていないときだけ出す', () => {
    const { works } = judge({
      worktrees: [
        worktree('/old', 30),
        worktree('/new', 2),
        worktree('/clean', 30, { ahead: 0, dirty: 0 }),
      ],
    });
    expect(Object.keys(works)).toEqual(['worktree:/old']);
  });
});

describe('終えた作業票の worktree', () => {
  it('変更が残っていれば出す。やめた作業票のものは出さない', () => {
    const keys = (status: string) =>
      Object.keys(
        judge({
          tickets: [ticket('003-a', { status, worktree: '/w' })],
          worktrees: [worktree('/w', 30)],
        }).works,
      );
    expect(keys('done')).toEqual(['worktree:/w']);
    expect(keys('dropped')).toEqual([]);
  });
});

/** 設計 §4 の 2 つの表。審査の照合の番号は、本物の依頼と同じ。 */
describe('止まっていた 4 件の見え方', () => {
  const confirmed = (id: string, ref: number) =>
    request(id, {
      kind: 'judgement-confirm',
      ref: `reconciliation:${ref}`,
      answer_choice: 'as-codex',
      answered_at: LONG_AGO,
      settled_at: LONG_AGO,
    });
  const requests = [
    confirmed('R-20261202-376132', 2),
    confirmed('R-20261202-c9a4c9', 3),
    confirmed('R-20261202-0ef04c', 4),
    request('R-20261203-da9a00', {
      kind: 'extension-review',
      ref: 'reconciliation:7',
      answer_choice: 'proceed',
      answered_at: LONG_AGO,
      settled_at: LONG_AGO,
    }),
    request('R-20261202-fb3092', {
      kind: 'rule-pr',
      status: 'presented',
      ref: `pr:34@${'a'.repeat(40)}`,
    }),
  ];
  const rows = [
    row(901, '救急車', { reconciliationIds: [2] }),
    row(902, '砂嵐', { reconciliationIds: [3] }),
    row(903, '5飛び', { reconciliationIds: [4] }),
    row(904, 'スペード返し', {
      status: 'screening',
      phase: null,
      jobUpdatedAt: null,
      reconciliationIds: [1, 7],
    }),
    row(907, '号砲', { phase: 'pr_open', pr: 34 }),
  ];
  const tickets = (codex: Fields = {}, loop: Fields = {}) => [
    ticket('003-codex', { worktree: '/w', ...codex }, 'Codex の修正'),
    ticket('004-loop', {
      source: 'R-20261202-376132,R-20261202-c9a4c9,R-20261202-0ef04c',
      blocked_by: '003-codex',
      ...loop,
    }),
    ticket('005-spade', {
      source: 'R-20261203-da9a00',
      blocked_by: '004-loop',
    }),
    ticket('007-preview', {
      source: 'R-20261202-fb3092',
      worktree: '/p',
    }),
  ];
  const worktrees = [worktree('/w', 700), worktree('/p', 700)];

  it('4 件は順番待ちになり、元の Codex の修正を再開できる', () => {
    const { works, rules } = judge({
      requests,
      rows,
      worktrees,
      tickets: tickets(),
    });
    for (const id of ['P901', 'P902', 'P903', 'P904']) {
      expect(rules[id], id).toMatchObject({
        state: 'waiting',
        resume: 'ticket:003-codex',
      });
    }
    expect(works['ticket:003-codex']).toMatchObject({
      state: 'stalled',
      tab: 'others',
      claimable: true,
    });
    expect(rules['P907']).toEqual({
      state: 'ask',
      works: ['ticket:007-preview'],
    });
  });

  it('3 件の公開まで終わると、スペード返しが始められるに変わる', () => {
    const { rules } = judge({
      requests,
      rows,
      worktrees,
      tickets: tickets({ status: 'done' }, { status: 'done' }),
    });
    expect(rules['P904']).toMatchObject({
      state: 'stalled',
      reason: '始められる',
      resume: 'ticket:005-spade',
    });
  });

  it('作業票がなければ、同じ段階に 24 時間いるルールを「次の担当がいない」と出す', () => {
    const { works, rules } = judge({
      requests,
      rows: [
        ...rows,
        row(905, 'マージ済み', { phase: 'merged' }),
        row(906, '動いたばかり', { jobUpdatedAt: ago(2) }),
      ],
    });
    for (const id of ['P901', 'P904', 'P905']) {
      expect(rules[id], id).toMatchObject({
        state: 'stalled',
        reason: '次の担当がいない',
      });
    }
    expect(rules['P906']).toMatchObject({ state: 'active' });
    expect(rules['P907']).toMatchObject({ state: 'ask' });
    expect(works['rule:905']?.title).toBe('マージ済み');
    expect(works['rule:906']).toBeUndefined();
  });
});

describe('frontmatter の書き換え', () => {
  it('決まった項目だけを変え、知らない行と本文を残す', () => {
    const text =
      '---\nstatus: claimed\nclaimed_by: claude (設計側: まとめ役)\nprd: a.md\n---\n\n# 題\n\nstatus: 本文\n';
    expect(setFields(text, { status: 'done', updated_at: 'X' })).toBe(
      '---\nstatus: done\nclaimed_by: claude (設計側: まとめ役)\nprd: a.md\nupdated_at: X\n---\n\n# 題\n\nstatus: 本文\n',
    );
    expect(() => setFields(text, { claimed_by: 'a\nstatus: done' })).toThrow();
  });
});

describe('CLI', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
      },
    });

  function setup() {
    const root = tempDir();
    const dir = join(root, 'state');
    const repo = join(root, 'repo');
    mkdirSync(join(dir, 'plans'), { recursive: true });
    mkdirSync(join(dir, 'inbox'));
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'a@example.test');
    git(repo, 'config', 'user.name', 'a');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a');
    const tree = join(root, 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'fix', tree);
    const board = join(root, 'cache/board.json');
    const run = (argv: string[], now = NOW, io = {}) => {
      let output = '';
      main([...argv, '--dir', dir], {
        now: new Date(now),
        repo,
        stdout: (text: string) => (output += text),
        ...io,
      });
      return output;
    };
    const status = (now = NOW) =>
      JSON.parse(run(['status', '--json', '--board', board], now)) as {
        works: Record<string, unknown>[];
        board: { asOf: string } | null;
        errors: string[];
      };
    const body = join(root, 'body.md');
    writeFileSync(
      body,
      '# 続き\n\n## なぜ止まると困るか\n\n困る\n\n## 次の一手\n\n続ける\n\n## 終わりの条件\n\n済む\n',
    );
    const note = join(root, 'note.md');
    writeFileSync(note, '済んだ\n');
    return { dir, repo, tree, board, run, status, body, note, root };
  }

  /** worktree に未コミットの変更を置き、最後に動いた時刻を決める。 */
  const edit = (tree: string, hours: number) => {
    const file = join(tree, 'new file.txt');
    writeFileSync(file, 'x');
    utimesSync(file, (NOW - hours * HOUR) / 1000, (NOW - hours * HOUR) / 1000);
  };

  it('作業票のない古い変更を見つけ、作業票にして、引き取り、終えられる', () => {
    const { run, status, tree, body, note, dir, board } = setup();
    edit(tree, 30);
    expect(status().works).toMatchObject([
      { key: `worktree:${tree}`, state: 'stalled', since: ago(30) },
    ]);
    const id = run([
      'add',
      '--slug',
      'fix',
      '--file',
      body,
      '--worktree',
      tree,
    ]).trim();
    expect(id).toBe('001-fix');
    expect(status().works).toMatchObject([
      { key: 'ticket:001-fix', state: 'stalled', since: ago(30) },
    ]);
    expect(() =>
      run(['add', '--slug', 'again', '--file', body, '--worktree', tree]),
    ).toThrow(/同じ作業の作業票がある/);

    const claim = (by: string, now = NOW) =>
      run(['claim', id, '--by', by, '--board', board], now);
    claim('claude');
    expect(status().works).toMatchObject([{ state: 'active' }]);
    expect(() => claim('codex')).toThrow(/24 時間以内に動いている/);
    expect(() => claim('codex', NOW + 23 * HOUR)).toThrow(/24 時間以内/);
    run(['touch', id], NOW + 20 * HOUR);
    expect(() => claim('codex', NOW + 43 * HOUR)).toThrow(/24 時間以内/);
    claim('codex', NOW + 45 * HOUR);

    run(['done', id, '--file', note], NOW + 46 * HOUR);
    const text = readFileSync(join(dir, 'plans/001-fix.md'), 'utf8');
    expect(text).toContain('status: done');
    expect(text).toMatch(/## 結果\(2027-01-03\)\n\n済んだ\n$/);
    expect(() => claim('claude', NOW + 99 * HOUR)).toThrow(/終わっている/);
    expect(existsSync(join(dir, 'plans/.work-status.lock'))).toBe(false);
  });

  it('動いている worktree は引き取れないが、手を離せば、すぐ引き取れる', () => {
    const { run, tree, body, board } = setup();
    edit(tree, 1);
    run(['add', '--slug', 'fix', '--file', body, '--worktree', tree]);
    const claim = () =>
      run(['claim', '001-fix', '--by', 'x', '--board', board]);
    expect(claim).toThrow(/24 時間以内/);
    run(['release', '001-fix']);
    expect(claim()).toBe('claimed 001-fix\n');
  });

  it('作ったばかりの worktree と branch の作業票は、すぐ引き取れる', () => {
    const { run, repo, body, board } = setup();
    // main の先頭が、1 時間前に動いた。
    const fresh = mkdtempSync(join(tmpdir(), 'work-status-'));
    dirs.push(fresh);
    execFileSync(
      'git',
      ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'b'],
      {
        env: { ...process.env, GIT_COMMITTER_DATE: ago(1) },
      },
    );
    const tree = join(realpathSync(fresh), 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'fresh', tree);
    git(repo, 'branch', 'only');
    run(['add', '--slug', 'a', '--file', body, '--worktree', tree]);
    run(['add', '--slug', 'b', '--file', body, '--branch', 'only']);
    for (const id of ['001-a', '002-b'])
      expect(run(['claim', id, '--by', 'x', '--board', board])).toBe(
        `claimed ${id}\n`,
      );
  });

  it('worktree の git が壊れているあいだは引き取れない', () => {
    const { run, repo, tree, body, board } = setup();
    edit(tree, 30);
    run(['add', '--slug', 'a', '--file', body, '--worktree', tree]);
    writeFileSync(join(repo, '.git/worktrees/tree/index'), 'broken');
    expect(() =>
      run(['claim', '001-a', '--by', 'x', '--board', board]),
    ).toThrow(/git を読めない/);
  });

  it('同じ branch や、同じ提案だけの作業票は 2 枚作れない', () => {
    const { run, body } = setup();
    const add = (slug: string, ...args: string[]) =>
      run(['add', '--slug', slug, '--file', body, ...args]);
    add('a', '--branch', 'fix');
    expect(() => add('b', '--branch', 'fix')).toThrow(/001-a/);
    add('c', '--proposals', '44');
    expect(() => add('d', '--proposals', '44,45')).toThrow(/002-c/);
  });

  it('順番待ちの作業は引き取れない', () => {
    const { run, body, board } = setup();
    run(['add', '--slug', 'a', '--file', body]);
    run(['add', '--slug', 'b', '--file', body, '--blocked-by', '001-a']);
    expect(() =>
      run(['claim', '002-b', '--by', 'x', '--board', board]),
    ).toThrow(/順番待ち/);
  });

  it('作業票に引き継いだ答えは、処理済みになる', () => {
    const { run, status, body, dir } = setup();
    const id = 'R-20261203-c99310';
    const file = join(dir, `inbox/${id}.md`);
    writeFileSync(
      file,
      `---\nid: ${id}\nkind: other\nstatus: answered\ncreated: ${LONG_AGO}\nrequested_by: x\nproposal: 44\nanswered_at: ${LONG_AGO}\n---\n# 題\n\n## 開発者の答え\n\n> すぐあがり\n`,
    );
    expect(status().works[0]?.key).toBe(`answer:${id}`);
    run(['add', '--slug', 'a', '--file', body, '--source', id]);
    expect(readFileSync(file, 'utf8')).toContain(`settled_at: ${ago(0)}`);
    expect(status().works).toMatchObject([
      {
        key: 'ticket:001-a',
        reason: '答えたが、始まっていない',
        since: LONG_AGO,
        tab: 'rules',
      },
    ]);
  });

  it('本番を読めないときは前の控えを残し、手元の判定を返す', () => {
    const { run, status, board, body } = setup();
    run(['add', '--slug', 'a', '--file', body]);
    const good = { asOf: LONG_AGO, rows: [row(905, '公開待ち')], rules: [] };
    const refresh = (result: object) =>
      JSON.parse(
        run(['status', '--json', '--refresh-board', '--board', board], NOW, {
          runBoard: () => result,
        }),
      );
    expect(refresh({ error: 'ログイン切れ' })).toMatchObject({
      board: null,
      boardError: 'ログイン切れ',
      works: [{ key: 'ticket:001-a' }],
    });
    refresh({ board: good });
    expect(statSync(board).mode & 0o777).toBe(0o600);
    refresh({ error: 'ログイン切れ' });
    expect(status().board?.asOf).toBe(LONG_AGO);
    expect(status().works.map((w) => w.key)).toContain('rule:905');
  });

  it('git を読めなくても、答えと作業票の判定を返す。引き取りは止める', () => {
    const { run, body, root, board } = setup();
    run(['add', '--slug', 'a', '--file', body]);
    const io = { repo: join(root, 'none') };
    const output = run(['status', '--json', '--board', board], NOW, io);
    expect(JSON.parse(output)).toMatchObject({
      errors: [expect.stringContaining('git')],
      works: [{ key: 'ticket:001-a' }],
    });
    expect(() =>
      run(['claim', '001-a', '--by', 'x', '--board', board], NOW, io),
    ).toThrow(/git/);
  });

  it('知らないオプション、置き場所の外を指す番号、足りない本文を拒む', () => {
    const { run, root, note } = setup();
    expect(() => run(['status', '--force'])).toThrow(/知らないオプション/);
    expect(() => run(['touch', '../../x'])).toThrow(/NNN-slug/);
    expect(() => run(['add', '--slug', 'a', '--file', note])).toThrow(/見出し/);
    expect(() =>
      run([
        'add',
        '--slug',
        'a',
        '--file',
        join(root, 'body.md'),
        '--source',
        'R-20270101-ffffff',
      ]),
    ).toThrow(/確認の依頼がない/);
  });
});
