#!/usr/bin/env node
// 止まっている作業を見つけ、作業票(dev-state の plans/)を作る・引き取る・終える CLI。
// 設計: docs/specs/2027-01-01-resumable-work-design.md / 手順: docs/runbooks/resume-work.md
//
//   node scripts/work-status.mjs status [--json] [--refresh-board]
//   node scripts/work-status.mjs add --slug <slug> --file <body.md> [--proposals 44,45]
//        [--source R-...,R-...] [--blocked-by 003-slug,R-...] [--worktree <abs path>]
//        [--branch <name>] [--prd <path>]
//   node scripts/work-status.mjs claim <id> --by <name>
//   node scripts/work-status.mjs touch <id>
//   node scripts/work-status.mjs release <id>
//   node scripts/work-status.mjs done <id> --file <result.md>
//   node scripts/work-status.mjs drop <id> --file <reason.md>
//
// 置き場所は `--dir <dev-state のプロジェクトの絶対パス>` か環境変数 WORK_STATE_DIR で渡す。
// 「止まっている」の判定はここだけに置く。大富豪判断アプリも、この出力を表示するだけである。
// 手元のファイルと git だけで判定する。本番の状態は、最後に読めた控えを使う。
// 作業を始めるのは、開発者が「再開する」を押して開いたセッションだけである。この道具は始めない。

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildModel,
  isPending,
  parseRequest,
  questionOf,
  quotedName,
  rowOf,
  tabOf,
} from './decision-inbox-app/model.js';
import { parseFrontmatter, stripControlCharacters } from './lessons.mjs';
import { settleRequest } from './review-inbox.mjs';

const HOUR = 60 * 60 * 1000;
/** これより長く動きがなければ、止まっているとみなす。 */
export const STALL_MS = 24 * HOUR;
/** 答えが処理されるのを待つ時間。 */
export const ANSWER_MS = HOUR;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_FILE = '.work-status.lock';
const MAX_BODY_BYTES = 64 * 1024;
export const ENV_DIR = 'WORK_STATE_DIR';

const TICKET_ID = /^\d{3}-[a-z0-9][a-z0-9-]{0,79}$/;
const REQUEST_ID = /^R-\d{8}-[0-9a-f]{6}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
const PROPOSAL = /^[1-9]\d{0,8}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const PRD = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const STATUSES = ['draft', 'ready', 'claimed', 'done', 'dropped'];
const SECTIONS = ['なぜ止まると困るか', '次の一手', '終わりの条件'];

const REPO = fileURLToPath(new URL('..', import.meta.url));
export const BOARD_FILE = join(
  homedir(),
  'Library/Caches/daifugo-together/board.json',
);

export class WorkError extends Error {}

const list = (value) =>
  (value ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// 読む

/** 作業票を 1 枚読む。形が崩れていても捨てず、`error` を付けて返す。 */
export function parseTicket(text, id) {
  const broken = (error) => ({ id, title: id, status: null, error });
  if (!TICKET_ID.test(id)) return broken('ファイル名が NNN-slug.md の形でない');
  const parsed = parseFrontmatter(text);
  if (!parsed) return broken('frontmatter を読めない');
  const f = parsed.fields;
  if (!STATUSES.includes(f.status)) return broken('status が決まった値でない');
  const updatedAt = f.updated_at ? Date.parse(f.updated_at) : null;
  const releasedAt = f.released_at ? Date.parse(f.released_at) : null;
  if (Number.isNaN(updatedAt) || Number.isNaN(releasedAt)) {
    return broken('時刻を読めない');
  }
  const section = (name) =>
    parsed.body
      .split(/^## /m)
      .find((part) => part.startsWith(`${name}\n`))
      ?.slice(name.length)
      .trim() ?? null;
  return {
    id,
    status: f.status,
    title: parsed.body.match(/^# (.+)$/m)?.[1] ?? id,
    claimedBy: f.claimed_by ?? null,
    created: f.created ?? null,
    updatedAt,
    releasedAt,
    proposals: list(f.proposals),
    source: list(f.source),
    blockedBy: list(f.blocked_by),
    worktree: f.worktree ?? null,
    branch: f.branch ?? null,
    why: section(SECTIONS[0]),
    next: section(SECTIONS[1]),
  };
}

export function readTickets(dir) {
  const plans = join(dir, 'plans');
  if (!existsSync(plans)) return [];
  return readdirSync(plans, { withFileTypes: true })
    .filter(
      (e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.'),
    )
    .map((e) => e.name.slice(0, -3))
    .filter((id) => id !== 'README')
    .sort()
    .map((id) => {
      const path = join(plans, `${id}.md`);
      const ticket = parseTicket(readFileSync(path, 'utf8'), id);
      // 道具を使わずに書いた作業票には更新の時刻がないので、ファイルの時刻で代える。
      return {
        ...ticket,
        updatedAt: ticket.updatedAt ?? statSync(path).mtimeMs,
      };
    });
}

export function readRequests(dir) {
  const inbox = join(dir, 'inbox');
  if (!existsSync(inbox)) return [];
  return readdirSync(inbox)
    .filter(
      (name) => name.endsWith('.md') && REQUEST_ID.test(name.slice(0, -3)),
    )
    .sort()
    .map((name) => parseRequest(readFileSync(join(inbox, name), 'utf8')))
    .filter((r) => r && REQUEST_ID.test(r.id ?? ''));
}

function gitRunner(cwd, ...args) {
  // ほかのセッションが使っている worktree の index を、読むだけで書き換えない。
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** そのファイル(消えていれば、残っているいちばん近い親)の更新時刻。 */
function touchedAt(root, path) {
  for (let at = join(root, path); ; at = dirname(at)) {
    try {
      return statSync(at).mtimeMs;
    } catch {
      if (at === root || at === dirname(at)) return 0;
    }
  }
}

/** `git status --porcelain -z` のパス。名前の変更は、変更後のパスだけを使う。 */
function changedPaths(output) {
  const parts = output.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < parts.length; i += 1) {
    paths.push(parts[i].slice(3));
    if (/[RC]/.test(parts[i].slice(0, 2))) i += 1;
  }
  return paths;
}

/**
 * 主のチェックアウト以外の worktree。ahead は main に入っていない commit、
 * dirty は未コミットのファイルの数。lastMoved は、その変更が最後に動いた時刻(変更がなければ 0。
 * 作ったばかりの worktree の先頭は main の commit なので、動いた証拠にしない)。
 * lastCommit は、main に入ったものも含む先頭の commit の時刻。
 */
export function readWorktrees(repo, git = gitRunner) {
  const [, ...linked] = git(repo, 'worktree', 'list', '--porcelain')
    .split('\n\n')
    .filter((block) => block.trim());
  return linked.flatMap((block) => {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    if (!path || !existsSync(path)) return [];
    const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? null;
    try {
      const ahead = git(path, 'cherry', 'main', 'HEAD')
        .split('\n')
        .filter((line) => line.startsWith('+')).length;
      const dirty = changedPaths(
        git(path, 'status', '--porcelain', '-z', '-uall'),
      );
      const commit = Number(git(path, 'log', '-1', '--format=%ct')) * 1000;
      return [
        {
          path,
          branch,
          ahead,
          dirty: dirty.length,
          lastMoved: Math.max(
            ahead ? commit : 0,
            ...dirty.map((p) => touchedAt(path, p)),
          ),
          lastCommit: commit,
        },
      ];
    } catch {
      return [{ path, branch, ahead: 0, dirty: 0, lastMoved: 0, error: true }];
    }
  });
}

/** その名前の branch の時刻(意味は readWorktrees と同じ)。なければ null。git を読めなければ投げる。 */
function branchTime(repo, branch, git = gitRunner) {
  if (!BRANCH.test(branch)) return null;
  const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  const found = git(
    repo,
    'for-each-ref',
    '--format=%(refname) %(committerdate:unix)',
    ...refs,
  )
    .split('\n')
    .map((line) => line.split(' '));
  for (const ref of refs) {
    const time = found.find(([name]) => name === ref)?.[1];
    if (!time) continue;
    const lastCommit = Number(time) * 1000;
    const ahead = git(repo, 'cherry', 'main', ref)
      .split('\n')
      .some((line) => line.startsWith('+'));
    return { lastMoved: ahead ? lastCommit : 0, lastCommit };
  }
  return null;
}

export function readBoard(file = BOARD_FILE) {
  try {
    const board = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(board.rows) && !Number.isNaN(Date.parse(board.asOf))) {
      return board;
    }
  } catch {
    // 控えがない、または壊れている。
  }
  return null;
}

/** 本番の状態を読み、控えを置き換える。読めなければ、前の控えを残して理由を返す。 */
export function refreshBoard(file = BOARD_FILE, run = runBoard) {
  const result = run();
  if (result.error) return result.error;
  // 提案の本文が入るので、git の管理の外に、本人だけが読める形で置く。
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeAtomically(file, JSON.stringify(result.board), 0o600);
  return null;
}

function runBoard() {
  const result = spawnSync(
    process.execPath,
    [join(REPO, 'scripts/factory-board.mjs')],
    { encoding: 'utf8', timeout: 90000, maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.error || result.status !== 0) {
    return {
      error:
        result.error?.message ||
        (result.stderr || '').trim().split('\n').pop() ||
        `終了コード ${result.status}`,
    };
  }
  try {
    const board = JSON.parse(result.stdout);
    if (!Array.isArray(board.rows)) throw new Error('rows');
    return { board };
  } catch {
    return { error: '本番の状態を JSON として読めませんでした' };
  }
}

// ---------------------------------------------------------------------------
// 判定(入力だけから決まる。ファイルも git も読まない)

const inTokyo = (ms) => iso(ms + 9 * HOUR).slice(0, 10);

/**
 * 作業ごとの状態。
 * - `stalled`: 止まっている。`claimable` なら、いま引き取れる
 * - `waiting`: 順番待ち。`root` は、たどった先で止まっている作業
 * - `active`: 24 時間以内に動いた
 */
export function evaluate({
  requests,
  tickets,
  worktrees,
  branches = {},
  rows = [],
  now,
}) {
  const requestById = new Map(requests.map((r) => [r.id, r]));
  const ticketById = new Map(tickets.map((t) => [t.id, t]));
  const isOpen = (t) => t.status !== 'done' && t.status !== 'dropped';
  // 時計のずれを超えて未来の時刻は、動いた証拠にしない。
  const past = (times) =>
    Math.max(0, ...times.filter((t) => t && t <= now + CLOCK_SKEW_MS));

  const worktreeOf = (t) =>
    worktrees.find(
      (w) =>
        (t.worktree && w.path === t.worktree) ||
        (t.branch && w.branch === t.branch),
    );
  /** 途中の成果が、最後に動いた時刻。なければ 0。 */
  const progressOf = (t) =>
    past([worktreeOf(t)?.lastMoved, branches[t.branch]?.lastMoved]);

  const linkedRows = (t) =>
    rows.filter(
      (row) =>
        t.proposals?.includes(String(row.number)) ||
        t.source?.some((id) => {
          const r = requestById.get(id);
          return r && rowOf(r, rows) === row;
        }),
    );
  const isRuleTicket = (t) =>
    Boolean(t.proposals?.length) ||
    Boolean(
      t.source?.some((id) => {
        const r = requestById.get(id);
        return r && tabOf(r) === 'rules';
      }),
    );

  const works = new Map();
  const visiting = new Set();

  function blockersOf(t) {
    const open = [];
    const missing = [];
    let endedAt = 0;
    for (const id of t.blockedBy) {
      const ticket = ticketById.get(id);
      const request = requestById.get(id);
      if (ticket) {
        if (isOpen(ticket)) open.push({ ticket });
        else endedAt = Math.max(endedAt, ticket.updatedAt);
      } else if (request) {
        if (isPending(request)) open.push({ request });
        else
          endedAt = Math.max(
            endedAt,
            Date.parse(request.answered_at ?? request.withdrawn_at ?? '') || 0,
          );
      } else missing.push(id);
    }
    return { open, missing, endedAt };
  }

  function stateOf(t) {
    const stalled = (reason, since, claimable = true) => ({
      state: 'stalled',
      reason,
      since,
      claimable,
    });
    if (t.error) {
      return stalled(`作業票の形が崩れている: ${t.error}`, t.updatedAt, false);
    }
    const progress = progressOf(t);
    const moved =
      t.status === 'claimed'
        ? past([
            t.updatedAt,
            progress,
            // 少しずつ main に入れながら続けている作業は、固有の commit が残らない。
            worktreeOf(t)?.lastCommit,
            branches[t.branch]?.lastCommit,
          ])
        : progress;
    const held = t.status === 'claimed' || progress > (t.releasedAt ?? 0);
    if (held && now - moved < STALL_MS) {
      return { state: 'active', reason: '動いている', since: moved };
    }
    const { open, missing, endedAt } = blockersOf(t);
    if (missing.length) {
      return stalled(
        `待っている相手が見つからない: ${missing.join('、')}`,
        t.updatedAt,
        false,
      );
    }
    if (open.length) {
      const waitingFor = open.map(({ ticket, request }) =>
        ticket
          ? { key: `ticket:${ticket.id}`, title: ticket.title }
          : { key: null, title: `あなたの答え(${questionOf(request)})` },
      );
      const below = open
        .filter((x) => x.ticket)
        .map(({ ticket }) => workOf(ticket));
      if (below.some((w) => w === null || w.cycle)) {
        return {
          ...stalled('作業票どうしが互いを待っている', t.updatedAt, false),
          cycle: true,
        };
      }
      const root = below.map((w) => (w.state === 'stalled' ? w.key : w.root));
      return {
        state: 'waiting',
        reason: `順番待ち: ${waitingFor.map((x) => x.title).join('、')}`,
        since: null,
        waitingFor,
        root: root.find(Boolean) ?? null,
      };
    }
    // 動いているかどうかがわからないので、引き取らせない。
    if (worktreeOf(t)?.error) {
      return stalled(
        '途中の成果がある worktree の git を読めない',
        t.updatedAt,
        false,
      );
    }
    if (t.status === 'draft') return stalled('下書きのまま', t.updatedAt);
    if (t.status === 'claimed') return stalled('途中で止まっている', moved);
    const created = Date.parse(`${t.created}T00:00:00+09:00`) || t.updatedAt;
    if (progress) return stalled('途中で止まっている', progress);
    if (endedAt) return stalled('始められる', Math.max(endedAt, created));
    const answered = past(
      t.source.map((id) => Date.parse(requestById.get(id)?.answered_at ?? '')),
    );
    return answered
      ? stalled('答えたが、始まっていない', answered)
      : stalled('始められる', created);
  }

  function workOf(t) {
    const key = `ticket:${t.id}`;
    if (works.has(key)) return works.get(key);
    if (visiting.has(key)) return null;
    visiting.add(key);
    const state = stateOf(t);
    visiting.delete(key);
    const tree = worktreeOf(t);
    const lost =
      !t.error && (t.worktree || t.branch) && !tree && !branches[t.branch];
    const work = {
      key,
      type: 'ticket',
      id: t.id,
      title: t.title,
      why: t.why ?? null,
      next: t.next ?? null,
      tab: isRuleTicket(t) ? 'rules' : 'others',
      rules: t.error ? [] : linkedRows(t).map((row) => row.proposalId),
      detail: lost
        ? '作業票に書かれた worktree も branch も見つからない'
        : tree && (tree.ahead || tree.dirty)
          ? leftovers(tree)
          : null,
      ...state,
    };
    works.set(key, work);
    return work;
  }

  const leftovers = (w) =>
    `main に入っていない commit ${w.ahead} 件、未コミットのファイル ${w.dirty} 件`;

  for (const t of tickets) if (isOpen(t)) workOf(t);

  // 待っている側の作業を、待たれている側にも書く。
  for (const t of tickets.filter((x) => isOpen(x) && !x.error)) {
    for (const id of t.blockedBy) {
      const work = works.get(`ticket:${id}`);
      if (work) (work.blocks ??= []).push(t.title);
    }
  }

  // 答えたのに、処理した記録も作業票もない。
  const covered = (r) =>
    tickets.some(
      (t) =>
        t.source?.includes(r.id) &&
        // 答えより前に作って、もう閉じた作業票は、この答えを扱っていない。
        (isOpen(t) || (t.created ?? '') >= inTokyo(Date.parse(r.answered_at))),
    ) ||
    // この答えを待っていた作業票が続きをするので、同じ話を 2 行にしない。
    tickets.some(
      (t) =>
        t.blockedBy?.includes(r.id) &&
        (isOpen(t) || t.updatedAt >= Date.parse(r.answered_at)),
    );
  for (const r of requests) {
    if (r.status !== 'answered' || r.settled_at || covered(r)) continue;
    const since = Date.parse(r.answered_at);
    const stale = !(now - since < ANSWER_MS);
    const row = rowOf(r, rows);
    works.set(`answer:${r.id}`, {
      key: `answer:${r.id}`,
      type: 'answer',
      id: r.id,
      title: [row?.name ?? quotedName(r.body), questionOf(r)]
        .filter(Boolean)
        .join(': '),
      why: null,
      next: null,
      tab: tabOf(r),
      rules: row ? [row.proposalId] : [],
      detail: null,
      state: stale ? 'stalled' : 'active',
      reason: stale ? '答えたが、始まっていない' : '答えたばかり',
      since,
      claimable: false,
    });
  }

  // 担当のわからない変更。終えたはずの作業票の worktree に残った変更も、ここに出す。
  const owned = new Set(
    tickets
      .filter((t) => !t.error && t.status !== 'done')
      .map((t) => worktreeOf(t)?.path)
      .filter(Boolean),
  );
  for (const w of worktrees) {
    if (owned.has(w.path)) continue;
    if (!w.error && !w.ahead && !w.dirty) continue;
    if (!w.error && now - past([w.lastMoved]) < STALL_MS) continue;
    works.set(`worktree:${w.path}`, {
      key: `worktree:${w.path}`,
      type: 'worktree',
      id: w.path,
      title: `担当のわからない変更: ${w.branch ?? w.path.split('/').slice(-2).join('/')}`,
      why: null,
      next: null,
      tab: 'others',
      rules: [],
      detail: w.error ? 'git の状態を読めない' : leftovers(w),
      state: 'stalled',
      reason: '作業票のない worktree に変更が残っている',
      since: w.lastMoved || null,
      claimable: false,
    });
  }

  // 公開前のルール。確認の依頼を待っているものは、判断待ちに出る。
  const all = [...works.values()];
  const rules = {};
  const rank = (w) =>
    w.state === 'stalled' ? 0 : w.root ? 1 : w.state === 'active' ? 2 : 3;
  const model = buildModel({ requests, specs: [], rows });
  for (const { row, reqs, history } of [
    ...model.rules.asks,
    ...model.rules.quiet,
  ]) {
    if (!row) continue;
    const linked = all
      .filter((w) => w.rules.includes(row.proposalId))
      .sort((a, b) => rank(a) - rank(b));
    const entry = { works: linked.map((w) => w.key) };
    if (reqs.length) {
      rules[row.proposalId] = { ...entry, state: 'ask' };
      continue;
    }
    const [first] = linked;
    if (first) {
      rules[row.proposalId] = {
        ...entry,
        state: first.state,
        reason: first.reason,
        since: first.since,
        resume: first.state === 'stalled' ? first.key : (first.root ?? null),
      };
      continue;
    }
    const time = (value) => (value ? new Date(value).getTime() : 0);
    const since = past([
      time(row.createdAt),
      time(row.statusChangedAt),
      time(row.jobUpdatedAt),
      ...history.flatMap((r) => [time(r.answered_at), time(r.settled_at)]),
    ]);
    const stale = !(now - since < STALL_MS);
    const key = `rule:${row.number}`;
    if (stale) {
      works.set(key, {
        key,
        type: 'rule',
        id: String(row.number),
        title: row.name,
        why: null,
        next: null,
        tab: 'rules',
        rules: [row.proposalId],
        detail: null,
        state: 'stalled',
        reason: '次の担当がいない',
        since,
        claimable: false,
      });
    }
    rules[row.proposalId] = {
      works: stale ? [key] : [],
      state: stale ? 'stalled' : 'active',
      reason: stale ? '次の担当がいない' : '動いている',
      since,
      resume: stale ? key : null,
    };
  }

  const stamp = (x) => ({ ...x, since: x.since ? iso(x.since) : null });
  return {
    works: [...works.values()].map((w) => {
      const work = {
        root: null,
        waitingFor: [],
        blocks: [],
        claimable: false,
        ...w,
      };
      delete work.cycle;
      return stamp(work);
    }),
    rules: Object.fromEntries(
      Object.entries(rules).map(([id, r]) => [
        id,
        r.state === 'ask' ? r : stamp(r),
      ]),
    ),
  };
}

/** 手元のファイルと git を読んで判定する。git を読めなくても、ほかの判定は返す。 */
export function readStatus({ dir, repo = REPO, boardFile = BOARD_FILE, now }) {
  const requests = readRequests(dir);
  const tickets = readTickets(dir);
  const board = readBoard(boardFile);
  const errors = [];
  let worktrees = [];
  const branches = {};
  try {
    worktrees = readWorktrees(repo);
    for (const { branch } of tickets) {
      if (branch) branches[branch] = branchTime(repo, branch);
    }
  } catch (error) {
    errors.push(`git を読めませんでした: ${error.message.split('\n')[0]}`);
  }
  return {
    asOf: iso(now.getTime()),
    board,
    errors,
    ...evaluate({
      requests,
      tickets,
      worktrees,
      branches,
      rows: board?.rows ?? [],
      now: now.getTime(),
    }),
  };
}

// ---------------------------------------------------------------------------
// 作業票を書く

function writeAtomically(path, text, mode = 0o644) {
  const temp = join(
    dirname(path),
    `.${path.split('/').pop()}.${process.pid}.tmp`,
  );
  writeFileSync(temp, text, { mode });
  renameSync(temp, path);
}

/** 作業票の変更を 1 つずつにする。2 つのセッションが、同じ作業を引き取らないように。 */
function withLock(dir, action) {
  const path = join(dir, 'plans', LOCK_FILE);
  const take = () => writeFileSync(path, `${process.pid}\n`, { flag: 'wx' });
  try {
    take();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    if (Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS) {
      throw new WorkError('ほかの実行が作業票を書いている。少し待ってやり直す');
    }
    rmSync(path, { force: true });
    take();
  }
  try {
    return action();
  } finally {
    rmSync(path, { force: true });
  }
}

/** frontmatter の決まった項目だけを書き換える。ほかの行と本文は、そのまま残す。 */
export function setFields(text, updates) {
  const end = text.indexOf('\n---', 3);
  if (!text.startsWith('---\n') || end < 0) {
    throw new WorkError('frontmatter を読めない');
  }
  const lines = text.slice(4, end).split('\n');
  for (const [key, value] of Object.entries(updates)) {
    const line = value === null ? `${key}:` : `${key}: ${value}`;
    if (/[\r\n]/.test(line)) throw new WorkError(`${key} に改行は書けない`);
    const at = lines.findIndex((x) => x.startsWith(`${key}:`));
    if (at >= 0) lines[at] = line;
    else if (value !== null) lines.push(line);
  }
  return `---\n${lines.join('\n')}${text.slice(end)}`;
}

function ticketPath(dir, id) {
  if (!TICKET_ID.test(id ?? '')) {
    throw new WorkError('作業票の番号は NNN-slug の形で渡す');
  }
  const path = join(dir, 'plans', `${id}.md`);
  if (!existsSync(path)) throw new WorkError(`作業票がない: ${id}`);
  return path;
}

function readBody(path) {
  if (!path || !existsSync(path) || !statSync(path).isFile()) {
    throw new WorkError('--file のファイルがない');
  }
  const buffer = readFileSync(path);
  if (buffer.length > MAX_BODY_BYTES)
    throw new WorkError('--file が大きすぎる');
  const body = stripControlCharacters(
    buffer.toString('utf8').replace(/\r\n?/g, '\n'),
  ).trim();
  if (!body) throw new WorkError('--file が空');
  return body;
}

export function addTicket({ dir, repo = REPO, now }, options) {
  const { slug, file, prd, branch } = options;
  if (!SLUG.test(slug ?? '')) throw new WorkError('--slug は小文字・数字・-');
  const proposals = list(options.proposals);
  const source = list(options.source);
  const blockedBy = list(options.blockedBy);
  if (!proposals.every((x) => PROPOSAL.test(x))) {
    throw new WorkError('--proposals は提案の番号');
  }
  if (prd !== undefined && !PRD.test(prd)) throw new WorkError('--prd の形');
  const body = readBody(file);
  if (!/^# \S/.test(body)) throw new WorkError('本文は「# 」の見出しで始める');
  for (const name of SECTIONS) {
    if (!body.includes(`\n## ${name}\n`)) {
      throw new WorkError(`本文に「## ${name}」が要る`);
    }
  }
  let worktree;
  if (options.worktree !== undefined) {
    const path = existsSync(options.worktree)
      ? realpathSync(options.worktree)
      : options.worktree;
    worktree = readWorktrees(repo).find((w) => w.path === path)?.path;
    if (!worktree) throw new WorkError('--worktree がこのリポジトリにない');
  }
  if (branch !== undefined && branchTime(repo, branch) === null) {
    throw new WorkError('--branch がこのリポジトリにない');
  }
  return withLock(dir, () => {
    const tickets = readTickets(dir);
    const requests = readRequests(dir);
    for (const id of source) {
      if (!requests.some((r) => r.id === id)) {
        throw new WorkError(`確認の依頼がない: ${id}`);
      }
    }
    for (const id of blockedBy) {
      if (![...tickets, ...requests].some((x) => x.id === id)) {
        throw new WorkError(`待つ相手がない: ${id}`);
      }
    }
    for (const t of tickets) {
      if (t.status === 'done' || t.status === 'dropped' || t.error) continue;
      if (
        t.source.some((x) => source.includes(x)) ||
        (worktree && t.worktree === worktree) ||
        (branch && t.branch === branch) ||
        // 提案の番号しか手がかりがないときは、同じ提案の作業票を 2 枚作らない。
        (!source.length &&
          !worktree &&
          !branch &&
          t.proposals.some((x) => proposals.includes(x)))
      ) {
        throw new WorkError(`同じ作業の作業票がある: ${t.id}`);
      }
    }
    const number =
      Math.max(
        0,
        ...tickets.map((t) => Number(/^\d{3}/.exec(t.id)?.[0] ?? 0)),
      ) + 1;
    const id = `${String(number).padStart(3, '0')}-${slug}`;
    const fields = {
      status: 'ready',
      claimed_by: '',
      created: inTokyo(now.getTime()),
      prd,
      proposals: proposals.join(','),
      source: source.join(','),
      blocked_by: blockedBy.join(','),
      worktree,
      branch,
      updated_at: iso(now.getTime()),
    };
    const head = Object.entries(fields)
      .filter(([key, value]) => value || key === 'claimed_by')
      .map(([key, value]) => `${key}: ${value}`.trimEnd());
    writeAtomically(
      join(dir, 'plans', `${id}.md`),
      `---\n${head.join('\n')}\n---\n\n${body}\n`,
    );
    // 作業票に引き継いだ答えは、処理済みにする。
    for (const r of requests) {
      if (source.includes(r.id) && r.status === 'answered' && !r.settled_at) {
        settleRequest(join(dir, 'inbox'), r.id, now);
      }
    }
    return id;
  });
}

export function claimTicket(context, id, by) {
  const { dir, now } = context;
  const path = ticketPath(dir, id);
  const name = stripControlCharacters(by ?? '').trim();
  if (!name || name.length > 80 || /[\n\t]/.test(name)) {
    throw new WorkError('--by に、引き取る側の名前(80 文字まで)を書く');
  }
  return withLock(dir, () => {
    const status = readStatus(context);
    if (status.errors.length) throw new WorkError(status.errors[0]);
    const work = status.works.find((w) => w.key === `ticket:${id}`);
    if (!work) throw new WorkError(`${id} は、もう終わっている`);
    if (work.state === 'active') {
      throw new WorkError(
        `${id} は 24 時間以内に動いている(最後は ${work.since})。引き取らない`,
      );
    }
    if (work.state !== 'stalled' || !work.claimable) {
      throw new WorkError(`${id} は引き取れない。${work.reason}`);
    }
    const text = readFileSync(path, 'utf8');
    writeAtomically(
      path,
      setFields(text, {
        status: 'claimed',
        claimed_by: name,
        updated_at: iso(now.getTime()),
      }),
    );
    return work;
  });
}

/** 引き取った作業票の更新の時刻を新しくする・手を離す・終える・やめる。 */
export function updateTicket({ dir, now }, id, action, file) {
  const path = ticketPath(dir, id);
  const note = action === 'done' || action === 'drop' ? readBody(file) : null;
  withLock(dir, () => {
    const text = readFileSync(path, 'utf8');
    const ticket = parseTicket(text, id);
    if (ticket.error) throw new WorkError(ticket.error);
    if (ticket.status === 'done' || ticket.status === 'dropped') {
      throw new WorkError(`${id} は、もう終わっている`);
    }
    if (action === 'touch' && ticket.status !== 'claimed') {
      throw new WorkError(`${id} は引き取られていない`);
    }
    const at = iso(now.getTime());
    const updates = {
      touch: { updated_at: at },
      release: {
        status: 'ready',
        claimed_by: null,
        updated_at: at,
        released_at: at,
      },
      done: { status: 'done', updated_at: at },
      drop: { status: 'dropped', updated_at: at },
    }[action];
    const heading = action === 'done' ? '結果' : 'やめた理由';
    writeAtomically(
      path,
      setFields(text, updates) +
        (note ? `\n## ${heading}(${inTokyo(now.getTime())})\n\n${note}\n` : ''),
    );
  });
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `usage: node scripts/work-status.mjs <command> --dir <dev-state project>
  status [--json] [--refresh-board]
  add --slug <slug> --file <body.md> [--proposals 44,45] [--source R-...] [--blocked-by 003-slug,R-...] [--worktree <abs path>] [--branch <name>] [--prd <path>]
  claim <id> --by <name>
  touch <id>
  release <id>
  done <id> --file <result.md>
  drop <id> --file <reason.md>`;

const COMMANDS = {
  status: ['--json', '--refresh-board', '--board'],
  add: [
    '--slug',
    '--file',
    '--proposals',
    '--source',
    '--blocked-by',
    '--worktree',
    '--branch',
    '--prd',
  ],
  claim: ['--by', '--board'],
  touch: [],
  release: [],
  done: ['--file'],
  drop: ['--file'],
};
const FLAGS = ['--json', '--refresh-board'];

function parseArguments(command, args) {
  const options = {};
  const ids = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      ids.push(arg);
      continue;
    }
    if (arg !== '--dir' && !COMMANDS[command].includes(arg)) {
      throw new WorkError(`知らないオプション: ${arg}`);
    }
    if (arg in options) throw new WorkError(`${arg} は 1 回だけ渡す`);
    if (FLAGS.includes(arg)) options[arg] = true;
    else {
      i += 1;
      if (args[i] === undefined || args[i].startsWith('--')) {
        throw new WorkError(`${arg} に値が要る`);
      }
      options[arg] = args[i];
    }
  }
  const wanted = command === 'status' || command === 'add' ? 0 : 1;
  if (ids.length !== wanted) throw new WorkError(USAGE);
  return { options, id: ids[0] };
}

export function formatStatus({ works, errors, board }) {
  const lines = errors.map((error) => `ERROR ${error}`);
  const titleOf = (key) => works.find((w) => w.key === key)?.title;
  for (const [state, label] of [
    ['stalled', '止まっている'],
    ['waiting', '順番待ち'],
    ['active', '動いている'],
  ]) {
    const some = works.filter((w) => w.state === state);
    lines.push(`${label} ${some.length}`);
    for (const w of some) {
      lines.push(
        [
          `  ${w.key}`,
          stripControlCharacters(w.title).replace(/\s+/g, ' '),
          w.reason,
          w.since ?? '-',
          ...(w.root ? [`元: ${titleOf(w.root)}`] : []),
        ].join('\t'),
      );
    }
  }
  lines.push(`本番の状態の控え: ${board ? board.asOf : 'なし'}`);
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2), io = {}) {
  const out = io.stdout ?? ((text) => process.stdout.write(text));
  const env = io.env ?? process.env;
  const [command, ...args] = argv;
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new WorkError(USAGE);
  const { options, id } = parseArguments(command, args);
  const given = options['--dir'] ?? env[ENV_DIR];
  if (!given || !isAbsolute(given)) {
    throw new WorkError(`--dir か ${ENV_DIR} に、置き場所の絶対パスを渡す`);
  }
  if (!existsSync(join(given, 'plans'))) {
    throw new WorkError('置き場所に plans/ がない');
  }
  const context = {
    dir: given.replace(/\/+$/, ''),
    repo: io.repo ?? REPO,
    boardFile: options['--board'] ?? BOARD_FILE,
    now: io.now ?? new Date(),
  };
  switch (command) {
    case 'status': {
      const boardError = options['--refresh-board']
        ? refreshBoard(context.boardFile, io.runBoard)
        : null;
      const status = { ...readStatus(context), boardError };
      out(
        options['--json']
          ? `${JSON.stringify(status)}\n`
          : formatStatus(status) +
              (boardError ? `本番を読めませんでした: ${boardError}\n` : ''),
      );
      return;
    }
    case 'add':
      out(
        `${addTicket(context, {
          slug: options['--slug'],
          file: options['--file'],
          proposals: options['--proposals'],
          source: options['--source'],
          blockedBy: options['--blocked-by'],
          worktree: options['--worktree'],
          branch: options['--branch'],
          prd: options['--prd'],
        })}\n`,
      );
      return;
    case 'claim':
      claimTicket(context, id, options['--by']);
      out(`claimed ${id}\n`);
      return;
    default:
      updateTicket(context, id, command, options['--file']);
      out(`${command} ${id}\n`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `ERROR ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
