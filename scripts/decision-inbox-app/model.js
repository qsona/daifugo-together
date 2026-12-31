// 大富豪判断アプリの、画面に依らない部分。
// 確認の窓口の依頼と、本番の提案の状態から、2 つのタブに何をどの順で出すかを決める。

/** 種類だけで、ルールの話だと決まるもの。ref がなくてもルールのタブに出す。 */
const RULE_KINDS = new Set([
  'rule-pr',
  'extension-review',
  'judgement-confirm',
  'judgement-mismatch',
  'implement-stuck',
]);
/**
 * ref のうち、ルールを指すもの。審査の記録の番号か、`<出来事>:<番号>@…`(PR か実装の作業)。
 * 形の一覧は scripts/review-inbox.mjs の REF_KEY。コミットや日付だけのものは、ルールを指さない。
 */
const RULE_REF = /^(?:(?:reconciliation|check|judgement):\d+|[a-z-]+:\d+@.+)$/;

/** 「そのほか」のタブの欄。上から、先に片付けないとほかが進まない順。 */
export const OTHER_GROUPS = [
  { kind: 'human-task', label: '作業のお願い' },
  { kind: 'ui-review', label: '画面のレビュー' },
  { kind: 'other', label: '設計や方針の確認' },
  { kind: 'spec', label: 'まだ聞かれていない設計書' },
  {
    kind: 'lesson-check',
    label: '教訓の候補',
    hint: 'ルールの PR のコメントを、次のルール作りで守る教訓として残すか',
  },
];

export function parseRequest(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const body = m[2];
  return {
    ...fields,
    body,
    title: body.match(/^# (.+)$/m)?.[1] ?? fields.id,
  };
}

export const isPending = (r) => r.status === 'new' || r.status === 'presented';

/** 依頼を出すタブ。本番の状態は使わない(読めないときも、公開済みのルールでも変わらない)。 */
export function tabOf(r) {
  return RULE_KINDS.has(r.kind) || r.proposal || RULE_REF.test(r.ref || '')
    ? 'rules'
    : 'others';
}

/** 依頼がどのルールの話か。いまの一覧(公開前の提案)になければ null。 */
export function rowOf(r, rows) {
  if (r.proposal) return rows.find((x) => x.number === +r.proposal) ?? null;
  if (!RULE_REF.test(r.ref || '')) return null;
  const m = r.ref.match(/^([a-z-]+):(\d+)/);
  const [, type, digits] = m;
  const n = +digits;
  const has = {
    reconciliation: (x) => x.reconciliationIds?.includes(n),
    check: (x) => x.checkIds?.includes(n),
    judgement: (x) => x.judgementIds?.includes(n),
    pr: (x) => x.pr === n,
    'pr-closed': (x) => x.pr === n,
  }[type];
  return rows.find(has ?? ((x) => x.jobId === n)) ?? null;
}

/** 本文に引用された提案の名前。一覧にないルールの依頼を、名前で出すために使う。 */
export function quotedName(body) {
  return (body.match(/^名前:\n\n> (.+)$/m) || [])[1] ?? null;
}

/** 開発者が何を決めるのか。内部の種類の名前ではなく、問いで出す。 */
export function questionOf(r) {
  switch (r.kind) {
    case 'rule-pr':
      return 'できあがったルールを公開してよいか';
    case 'extension-review':
      return 'エンジンを拡張して進めるか';
    case 'judgement-mismatch':
      return 'AI の判定が割れた。どちらにするか';
    case 'judgement-confirm':
      if (/却下|遮断/.test(r.title)) return '却下してよいか';
      if (/通す|承認/.test(r.title)) return '実装に進めてよいか';
      return '審査の結果で確定してよいか';
    case 'implement-stuck':
      return '実装が止まった。やり直すか';
    case 'human-task':
      return `作業のお願い: ${r.title.replace(/^連鎖が止まった: /, '').replace(/\([^()]*\)$/, '')}`;
    case 'ui-review':
      return 'この画面でよいか';
    default:
      return r.title.replace(/^【[^】]*】/, '');
  }
}

/** 答えの短い書き方。 */
export function answerOf(r) {
  const label = {
    proceed: '進める',
    merge: '公開する',
    'as-codex': 'Codex の判定で確定',
    'as-claude': 'Claude の判定で確定',
    confirm: '判定のとおりに確定',
    retry: 'やり直す',
    fail: 'やめる',
    record: '記録する',
    skip: '教訓にしない',
  }[r.answer_choice];
  if (label) return label;
  if (r.answer_choice) return r.answer_choice;
  const text = (r.body.split(/^## 開発者の答え$/m)[1] ?? '')
    .replace(/^> ?/gm, '')
    .trim();
  return text ? `文章で答えた:「${text}」` : '答え済み';
}

/** 審査の結果について聞く種類。審査をやり直すたびに、新しい依頼が 1 件出る。 */
const JUDGING_KINDS = new Set([
  'extension-review',
  'judgement-confirm',
  'judgement-mismatch',
]);

/**
 * 審査がやり直されて古くなった依頼か。同じルールの審査の依頼は、いちばん新しい
 * 1 件(答え済みを含む)だけが、いまの結果について聞いている。
 * ref の番号では比べない(審査の記録の形ごとに番号が別なので、またいで比べられない)。
 */
export function isSuperseded(r, siblings) {
  return (
    JUDGING_KINDS.has(r.kind) &&
    siblings.some(
      (x) => JUDGING_KINDS.has(x.kind) && (x.created || '') > (r.created || ''),
    )
  );
}

/** 同じルールの同じ質問に、前に答えた依頼。いちばん新しいもの。なければ null。 */
export function previousAnswer(r, history) {
  return (
    history.find((h) => h.kind === r.kind && JUDGING_KINDS.has(r.kind)) ?? null
  );
}

const byCreated = (a, b) => (a.created || '').localeCompare(b.created || '');

/**
 * 教訓の候補の一覧に出す中身。形は docs/review-inbox/lesson-check.md のひな形。
 * 形が違えば null の項目になる(題名で出す)。
 */
export function lessonOf(r) {
  const target = r.body.match(/対象は「([^」]+)」\([^)]+\)の PR #(\d+)/);
  return {
    rule: target?.[1] ?? null,
    pr: +(target?.[2] ?? r.title.match(/PR #(\d+)/)?.[1] ?? 0) || null,
    comment:
      r.body
        .match(/^## 元のコメント.*\n\n((?:> ?.*\n?)+)/m)?.[1]
        .replace(/^> ?/gm, '')
        .trim() ?? null,
    advice: r.body.match(/^## 推奨\n\n`(record|skip)`/m)?.[1] ?? null,
  };
}

/**
 * 2 つのタブの中身。
 * rules: asks(判断が要る。古い順)と quiet(いまは判断なし)。1 行が 1 つのルール。
 * others: 種類ごとの欄。1 行が 1 件の依頼(または、まだ聞かれていない設計書)。
 */
export function buildModel({ requests, specs, rows }) {
  const entries = new Map();
  for (const row of rows)
    entries.set(`rule:${row.proposalId}`, {
      key: `rule:${row.proposalId}`,
      row,
      name: row.name,
      pending: [],
      history: [],
    });
  const others = [];
  for (const r of requests) {
    if (!isPending(r) && r.status !== 'answered') continue;
    if (tabOf(r) === 'others') {
      if (isPending(r)) others.push(r);
      continue;
    }
    const row = rowOf(r, rows);
    if (row) {
      const entry = entries.get(`rule:${row.proposalId}`);
      (isPending(r) ? entry.pending : entry.history).push(r);
    } else if (isPending(r)) {
      // 公開済みのルールの直しや、本番の状態を読めないとき。依頼だけで 1 行にする。
      const key = `rule:${r.proposal ? `proposal:${r.proposal}` : r.ref || r.id}`;
      const entry = entries.get(key) ?? {
        key,
        row: null,
        name: quotedName(r.body) ?? r.title,
        pending: [],
        history: [],
      };
      entry.pending.push(r);
      entries.set(key, entry);
    }
  }
  const asks = [];
  const quiet = [];
  for (const { pending, ...entry } of entries.values()) {
    entry.history.sort((a, b) =>
      (b.answered_at || '').localeCompare(a.answered_at || ''),
    );
    const siblings = [...pending, ...entry.history];
    pending.sort(byCreated);
    entry.reqs = pending.filter((r) => !isSuperseded(r, siblings));
    entry.superseded = pending.filter((r) => isSuperseded(r, siblings));
    (entry.reqs.length ? asks : quiet).push(entry);
  }
  asks.sort((a, b) => byCreated(a.reqs[0], b.reqs[0]));
  const known = new Set(OTHER_GROUPS.map((g) => g.kind));
  const groups = OTHER_GROUPS.map((g) => ({
    ...g,
    items:
      g.kind === 'spec'
        ? specs
        : others
            .filter(
              (r) =>
                r.kind === g.kind || (g.kind === 'other' && !known.has(r.kind)),
            )
            .sort(byCreated),
  })).filter((g) => g.items.length);
  return {
    rules: { asks, quiet },
    others: { groups },
    counts: {
      rules: asks.length,
      others: groups.reduce((n, g) => n + g.items.length, 0),
    },
  };
}

/** 開いたときに出すタブ。前に見ていたほう。そこに判断がなければ、判断のあるほう。 */
export function firstTab(saved, counts) {
  const last = saved === 'others' ? 'others' : 'rules';
  const other = last === 'rules' ? 'others' : 'rules';
  return counts[last] === 0 && counts[other] > 0 ? other : last;
}

/** 定期タスクが止まっているか。依頼は 24 時間ごとに見せ直されるので、最後に見せた時刻でわかる。 */
export function stoppedSince(requests, now) {
  const last = requests
    .filter((r) => r.status === 'presented' && r.presented_at)
    .map((r) => Date.parse(r.presented_at))
    .reduce((a, b) => Math.max(a, b), 0);
  return last && now - last > 48 * 36e5 ? new Date(last) : null;
}
