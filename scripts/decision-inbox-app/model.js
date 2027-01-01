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

/** 依頼の本文を `## 見出し` で分ける。引用の行は `> ` で始まるので、見出しと間違えない。 */
function sectionsOf(body) {
  return body
    .split(/^## /m)
    .slice(1)
    .map((part) => {
      const at = part.indexOf('\n');
      return at < 0
        ? { heading: part, text: '' }
        : { heading: part.slice(0, at), text: part.slice(at + 1) };
    });
}

/** label で始まる行の、すぐ下にある引用。なければ null。 */
function quoteBelow(text, label) {
  const lines = text.split('\n');
  let i = lines.findIndex((line) => line.startsWith(label));
  if (i < 0) return null;
  do i += 1;
  while (lines[i] === '');
  const quoted = [];
  for (; lines[i]?.startsWith('>'); i += 1)
    quoted.push(lines[i].replace(/^> ?/, ''));
  return quoted.join('\n').trim() || null;
}

const VERDICTS = { approve: '通す', reject: '却下', needs_review: '要確認' };
const REJECT_CATEGORIES = {
  contract: 'ゲームの外の情報に頼る',
  game_breaking: 'ゲームが成り立たなくなる',
  inappropriate: '不適切な内容',
  duplicate: '既存のルールと重複',
  unintelligible: '意味を読み取れない',
  other: 'そのほか',
};

/** 審査した AI 1 つの判定と理由。注入検査で止めたときは、その理由と証拠。 */
function judgeOf({ heading, text }) {
  const name = heading.match(/^(Codex|Claude|AI) の判定/)?.[1];
  if (!name) return null;
  const blocked = /^- E6 の最終判定: block/m.test(text);
  const verdict = text.match(
    /^- CX-01 の判定: (\w+)(?:\(区分 (\w+)[^)]*\))?(?: \/ 確信度 (\d+%))?/m,
  );
  if (!blocked && !verdict) return { name, verdict: null, reasons: [] };
  const reasons = blocked
    ? [
        ['理由', quoteBelow(text, '- L3 の理由')],
        ['根拠にした提案の文', quoteBelow(text, '- L3 の証拠')],
      ]
    : [
        ['くわしい理由', quoteBelow(text, '- 内部向けの理由')],
        ['提案者向けの理由', quoteBelow(text, '- 利用者向けの理由')],
      ];
  return {
    name,
    rejects: blocked || verdict[1] === 'reject',
    duplicate: !blocked && verdict[2] === 'duplicate',
    verdict: blocked
      ? '却下(AI への不正な指示の疑い)'
      : [
          VERDICTS[verdict[1]] ?? verdict[1],
          verdict[2] && `(${REJECT_CATEGORIES[verdict[2]] ?? verdict[2]})`,
          verdict[3] && `、確信度 ${verdict[3]}`,
        ]
          .filter(Boolean)
          .join(''),
    reasons: reasons
      .filter(([, value]) => value)
      .map(([label, value]) => ({ label, text: value })),
  };
}

/** PR の検査。読み取れなければ null。bad は、成功していない検査の行。 */
function checksOf(text) {
  const items = [...(text ?? '').matchAll(/^- (.+): (.+)$/gm)].map((m) => ({
    name: m[1].replace(/\(.*$/, ''),
    state: m[2].replaceAll('*', ''),
  }));
  if (!items.length) return null;
  const good = ({ name, state }) =>
    name === 'ほかの検査'
      ? /失敗 0 件 \/ 実行中 0 件/.test(state)
      : state === '成功';
  return {
    names: items.map((x) => x.name),
    bad: items.filter((x) => !good(x)),
  };
}

/**
 * AI のレビューの指摘。読み取れなければ null。
 * 指摘が載っていないとき(実行していない、失敗した、0 件)は、依頼に書かれた事情を note に入れる。
 * 件数は、載せた指摘を数えずに、依頼に書かれた数を使う(上限で切られることがあるため)。
 */
function reviewOf(text) {
  const first = (text ?? '').split('\n').find((line) => line.trim());
  if (!first) return null;
  const counts = first.match(/指摘 \d+ 件\(重 (\d+) \/ 中 (\d+) \/ 軽 (\d+)\)/);
  if (!counts)
    return /レビュー|指摘/.test(first)
      ? { note: first.replace(/\*\*|`/g, '') }
      : null;
  const [high, medium, low] = counts.slice(1).map(Number);
  const findings = text
    .split(/^(?=\d+\. 重さ )/m)
    .map((part) => ({
      aspect: part.match(/^\d+\. 重さ 重 \/ (.+?)\(モデルが書いた文章/)?.[1],
      text: quoteBelow(part, part.split('\n')[0]),
    }))
    .filter((x) => x.aspect && x.text);
  return { high, medium, low, findings };
}

/**
 * 依頼の本文から抜き出して、問いのすぐ下に出す判断の材料。文は要約せず、そのまま使う。
 * 対象は、却下の確認(AI の判定と理由)と、PR の公開(検査と、重い指摘)。ほかは null。
 * 本文の形は packages/pipeline/src の factory-request.ts と factory-packet.ts。
 */
export function digestOf(r) {
  const sections = sectionsOf(r.body.split(/^## 開発者の答え$/m)[0]);
  if (r.kind === 'rule-pr') {
    const textOf = (name) => sections.find((s) => s.heading === name)?.text;
    return {
      type: 'pr',
      checks: checksOf(textOf('PR の検査')),
      review: reviewOf(textOf('AI によるレビューの指摘')),
    };
  }
  if (!['judgement-confirm', 'judgement-mismatch'].includes(r.kind))
    return null;
  const judges = sections.map(judgeOf).filter(Boolean);
  return judges.some((j) => j.rejects) || /却下|遮断/.test(r.title)
    ? { type: 'rejection', judges }
    : null;
}

/**
 * 「重複」とした AI の理由に、名前がそのまま出てくるルール。
 * rules は main にあるルール、rows は公開前の提案。自分の提案は除く。
 * どのルールとの重複かは依頼の項目にないので、名前が完全に同じものだけを出し、推測しない。
 */
export function duplicatedRules(judges, { rules = [], rows = [], own = null }) {
  const text = judges
    .filter((j) => j.duplicate)
    .flatMap((j) => j.reasons.map((x) => x.text))
    .join('\n');
  const names = new Set(
    [...text.matchAll(/「([^「」]+)」|『([^『』]+)』/g)].map(
      (m) => m[1] ?? m[2],
    ),
  );
  return [
    ...rules.map((x) => ({
      name: x.name,
      text: x.description,
      released: true,
    })),
    ...rows
      .filter((x) => x.proposalId !== own)
      .map((x) => ({ name: x.name, text: x.body, released: false })),
  ].filter((x) => names.has(x.name));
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

/** 回答を書く場所の印。手順書(docs/review-inbox/runbook-details.md)が同じ文字列で扱う。 */
export const ANSWER_SLOT = '{ここに回答を書く}';

/** 続けて答えるときの、依頼 1 件の呼び名。教訓の候補は同じ題名が並ぶので、コメントの頭を添える。 */
function labelOf(r) {
  const comment =
    r.kind === 'lesson-check' &&
    lessonOf(r).comment?.replace(/\s+/g, ' ').trim();
  if (!comment) return `${r.id}「${r.title}」`;
  const head = [...comment];
  return `${r.id}「${r.title}」(コメント: ${head.slice(0, 40).join('')}${head.length > 40 ? '…' : ''})`;
}

/**
 * 新しいセッションに入れておく文。材料はアプリで読み終えているので、開発者は
 * 回答を書き込んで送るだけでよい。
 */
export function answerPrompt(items) {
  const ask =
    items.length === 1
      ? `大富豪判断アプリで読んだ確認の依頼 ${items[0].id}「${items[0].title}」に答えます。全文の再掲は不要です。\n\n${ANSWER_SLOT}`
      : [
          `大富豪判断アプリで読んだ確認の依頼 ${items.length} 件に答えます。全文の再掲は不要です。`,
          ...items.map((r, i) => `${i + 1}. ${labelOf(r)}\n${ANSWER_SLOT}`),
        ].join('\n\n');
  return `${ask}\n\ndocs/review-inbox/runbook-details.md の手順で記録し、確定やマージなど、答えに応じた処理まで進めてください。`;
}

/** 定期タスクが止まっているか。依頼は 24 時間ごとに見せ直されるので、最後に見せた時刻でわかる。 */
export function stoppedSince(requests, now) {
  const last = requests
    .filter((r) => r.status === 'presented' && r.presented_at)
    .map((r) => Date.parse(r.presented_at))
    .reduce((a, b) => Math.max(a, b), 0);
  return last && now - last > 48 * 36e5 ? new Date(last) : null;
}

const STEPS = ['提案', '審査', '実装', 'PR の承認', '公開'];
const EXTENSION_STEPS = ['提案', '審査', 'エンジンの拡張', ...STEPS.slice(2)];

/**
 * 「エンジンを拡張して進める」と答えたあと、まだ審査に戻っていないルールか。
 * 本番の状態は「確認中」のまま変わらないので、依頼の記録から決める。
 * 同じ質問がもう一度出ていても、進めると答えた事実は変わらない。拡張のあとで
 * 審査がやり直されて別の結果が出たら、そちらを使う。
 */
export function waitsForExtension({
  row,
  reqs = [],
  superseded = [],
  history = [],
}) {
  if (row?.status !== 'screening') return false;
  const newest = [...reqs, ...superseded, ...history]
    .filter((r) => JUDGING_KINDS.has(r.kind))
    .sort(byCreated)
    .at(-1);
  return (
    newest?.kind === 'extension-review' &&
    history.some(
      (r) => r.kind === 'extension-review' && r.answer_choice === 'proceed',
    )
  );
}

/**
 * ルールがいまいる段階。知らない組み合わせは、生の値をそのまま出す(黙って消さない)。
 * scheduled は、いまは止められる定期タスク(審査、PR の依頼と公開)が次に動く段階か。
 */
export function stageOf(entry) {
  const { row } = entry;
  const at = (index, label, scheduled = false) => ({
    steps: STEPS,
    at: index,
    label,
    scheduled,
  });
  if (waitsForExtension(entry))
    return {
      steps: EXTENSION_STEPS,
      at: 2,
      label: 'エンジンの拡張待ち',
      scheduled: false,
    };
  if (row.status === 'screening') {
    const label = {
      match_approve: '審査の結果は「通す」',
      match_card: '審査の結果は「遮断してカード」',
      match_reject: '審査の結果は「却下」',
      match_extension: '審査の結果は「エンジンの拡張が要る」',
      mismatch: '2 つの AI の判定が割れた',
    }[row.latestOutcome];
    return at(1, label ?? '審査待ち', true);
  }
  if (row.status === 'implementing') {
    const known = {
      queued: [2, '実装待ち'],
      implementing: [2, '実装中'],
      pr_open: [3, 'PR の検査と承認', true],
      merged: [4, '公開待ち', true],
    }[row.phase];
    if (known) return at(...known);
  }
  return at(1, `${row.status} / ${row.phase ?? '-'}`);
}

/**
 * 判断を待っていないものを「止まっている」と「動いている・順番待ち」に分ける。
 * 判定は scripts/work-status.mjs の結果(work)をそのまま使い、ここでは並べるだけにする。
 * ルールの行に出した作業は、作業としてもう一度は出さない。
 */
export function arrangeWork(model, work) {
  const works = work?.works ?? [];
  const byKey = new Map(works.map((w) => [w.key, w]));
  const shown = new Set();
  const rules = { stalled: [], moving: [] };
  const others = { stalled: [], moving: [] };
  const bucket = (state) => (state === 'stalled' ? 'stalled' : 'moving');
  for (const entry of model.rules.quiet) {
    const found = work?.rules?.[entry.row.proposalId] ?? null;
    for (const key of found?.works ?? []) shown.add(key);
    rules[bucket(found?.state)].push({ ...entry, work: found });
  }
  for (const w of works) {
    if (shown.has(w.key)) continue;
    const side = w.tab === 'rules' ? rules : others;
    side[bucket(w.state)].push({ key: w.key, item: w });
  }
  const sinceOf = (x) => x.work?.since ?? x.item?.since ?? '';
  for (const side of [rules, others])
    side.stalled.sort((a, b) => sinceOf(a).localeCompare(sinceOf(b)));
  return { rules, others, byKey };
}

/** そのルールに関わる作業。順番待ちのときは、止まっている元の作業も加える。 */
export function worksOf(entry, { work, byKey }) {
  const found = work?.rules?.[entry.row?.proposalId];
  const own = (found?.works ?? []).map((key) => byKey.get(key)).filter(Boolean);
  const roots = own.map((w) => byKey.get(w.root)).filter(Boolean);
  return [...new Set([...own, ...roots])];
}

/** 順番待ちの作業が、何のせいで進まないか。元の作業が止まっていなければ null。 */
export function rootOf(x, byKey) {
  return (
    byKey.get(x?.root ?? (x?.state === 'waiting' ? x.resume : null)) ?? null
  );
}

const RESUME = {
  ticket: [/^\d{3}-[a-z0-9-]+$/, (id) => `作業票 ${id}`],
  answer: [
    /^R-\d{8}-[0-9a-f]{6}$/,
    (id) => `答えが処理されていない確認の依頼 ${id}`,
  ],
  worktree: [/^\/[A-Za-z0-9._/-]+$/, (id) => `作業票のない worktree ${id}`],
  rule: [/^[1-9]\d*$/, (id) => `次の担当がいないルール(提案 #${id})`],
};

/**
 * 「再開する」で開くセッションに入れておく文。送るのは開発者。
 * 入れるのは形を確かめた番号と手順書の場所だけで、題名や提案の文章は入れない
 * (利用者が書いた文を、セッションへの指示に混ぜないため)。
 */
export function resumePrompt(w) {
  const [form, describe] = RESUME[w.type] ?? [];
  const target = form?.test(w.id)
    ? describe(w.id)
    : '`work-status.mjs status` で「止まっている」に出る作業のうち、番号やパスをここに書けないもの(形の崩れた作業票や、空白などを含むパスの worktree)';
  return `止まっている作業を再開してください。対象: ${target}\n\ndocs/runbooks/resume-work.md の手順で進めてください。`;
}
