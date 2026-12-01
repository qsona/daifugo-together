import type {
  EngineEvent,
  PendingChoiceRequest,
  SetTransition,
  SimReport,
} from '@daifugo/core';

type ResolutionEvent = Extract<
  EngineEvent,
  { type: 'effectApplied' | 'effectRejected' }
>;

/** ルール 1 本ぶんの観測値。 */
export interface RuleRunMetrics {
  /**
   * そのルールが 1 回以上発動したゲームの数。`gameStarted` から `gameEnded` までに
   * `ruleFired` が出たゲームを数える(SimReport.ruleFiredCounts とは別に数える。
   * 実装記録を参照)。
   */
  firedGames: number;
  /** firedGames / 完走したゲームの数。 */
  fireRate: number;
  /** `ruleFired` イベントの数(1 ゲームの中で何度発動しても数える)。 */
  firings: number;
  /**
   * ルールが返した効果の種類ごとの件数。realized は採用・重複、notRealized はそれ以外。
   * requestChoice は解決のイベントが出ないので、選択待ちになった回数を realized に数える。
   */
  effects: Record<string, { realized: number; notRealized: number }>;
  /** 選択の要求で求めた入力の種類(ルールが受け取る RuleInput の kind)ごとの件数。 */
  inputKinds: Record<string, number>;
  /** 選択の要求で始めたミニゲームの id ごとの件数。 */
  miniGames: Record<string, number>;
}

/**
 * 競合の解決 1 件。サーバーの `conflict_events`(room/reducer.ts の
 * reportRuleConflicts)と同じく、1 回の遷移の中で hook と conflictKey が同じ
 * 解決イベントを 1 組とし、2 件以上あるか、採用以外を含む組を数える。
 * conflictKey はカード id などを含むので、`:` より前の種類だけを残して集計する。
 */
export interface ConflictSummary {
  hook: string;
  keyKind: string;
  ruleIds: string[];
  adoptedRuleId: string;
  /** 2 本以上のルールが関わった組か(ルールどうしの相互作用)。 */
  crossRule: boolean;
  count: number;
  resolutions: Record<string, number>;
}

export interface RunMetrics {
  /** 終わったゲームの数(`gameEnded` の数。1 セットに複数ゲームあれば、その合計)。 */
  completedGames: number;
  avgTurnsPerGame: number;
  rules: Record<string, RuleRunMetrics>;
  conflicts: {
    /** サーバーの conflict_events と同じ基準で数えた組の数。 */
    total: number;
    /** そのうち、2 本以上のルールが関わった組の数。 */
    crossRule: number;
    groups: ConflictSummary[];
  };
  /**
   * 実行の途中でエンジンが無効にしたルール(port.disabledRuleIds)。効果が
   * 却下されたときに無効になり、例外と違ってイベントが残らないことがある。
   */
  disabledRuleIds: string[];
}

/** 選択の要求から、ルールが受け取る RuleInput の kind を求める。 */
export function inputKindOf(request: PendingChoiceRequest): string {
  switch (request.kind ?? 'cards') {
    case 'miniGame':
      return request.miniGame === 'binary_quiz_race'
        ? 'miniGameMultiResult'
        : 'miniGameResult';
    case 'player':
      return 'player';
    case 'integer':
      return 'integer';
    default:
      return 'cards';
  }
}

function increment(record: Record<string, number>, key: string, by = 1) {
  record[key] = (record[key] ?? 0) + by;
}

function emptyRule(): RuleRunMetrics {
  return {
    firedGames: 0,
    fireRate: 0,
    firings: 0,
    effects: {},
    inputKinds: {},
    miniGames: {},
  };
}

function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
}

/**
 * シミュレーションの遷移から、ルールごとの効果・選択の要求・競合の解決を数える。
 * `observe` を SimulateOptions に渡し、終わったら `finish` に SimReport を渡す。
 */
export function createMetricsCollector(ruleIds: readonly string[]) {
  const rules = new Map<string, RuleRunMetrics>(
    ruleIds.map((ruleId) => [ruleId, emptyRule()]),
  );
  const conflicts = new Map<string, ConflictSummary>();
  let total = 0;
  let completedGames = 0;
  let firedInGame = new Set<string>();
  const ruleOf = (ruleId: string) => {
    let entry = rules.get(ruleId);
    if (!entry) {
      entry = emptyRule();
      rules.set(ruleId, entry);
    }
    return entry;
  };

  let lastPendingKey: string | null = null;

  function observePendingChoice(state: SetTransition['state']) {
    const game = state.currentGame;
    const pending =
      state.phase.name === 'gameInProgress'
        ? game?.private.pendingChoice
        : undefined;
    if (!game || !pending) {
      lastPendingKey = null;
      return;
    }
    const requests = pending.simultaneousChoices ?? [pending];
    // ミニゲームの進行などで同じ選択待ちが続く間は、1 回だけ数える。
    const key = JSON.stringify([
      state.setId,
      state.results.length,
      game.public.turnCount,
      requests.map((request) => [
        request.ruleId,
        request.choiceId,
        request.player,
      ]),
    ]);
    if (key === lastPendingKey) return;
    lastPendingKey = key;
    for (const ruleId of new Set(requests.map((request) => request.ruleId))) {
      (ruleOf(ruleId).effects.requestChoice ??= {
        realized: 0,
        notRealized: 0,
      }).realized += 1;
    }
    for (const request of requests) {
      const metrics = ruleOf(request.ruleId);
      increment(metrics.inputKinds, inputKindOf(request));
      if (request.miniGame !== undefined) {
        increment(metrics.miniGames, request.miniGame);
      }
    }
  }

  function observe(transition: Pick<SetTransition, 'state' | 'events'>) {
    observePendingChoice(transition.state);
    const resolutions: ResolutionEvent[] = [];
    for (const event of transition.events) {
      if (event.type === 'gameStarted') {
        firedInGame = new Set();
        continue;
      }
      if (event.type === 'gameEnded') {
        completedGames += 1;
        for (const ruleId of firedInGame) ruleOf(ruleId).firedGames += 1;
        firedInGame = new Set();
        continue;
      }
      if (event.type === 'ruleFired') {
        firedInGame.add(event.ruleId);
        ruleOf(event.ruleId).firings += 1;
        continue;
      }
      if (event.type !== 'effectApplied' && event.type !== 'effectRejected') {
        continue;
      }
      const metrics = ruleOf(event.ruleId);
      // 受け付けられた requestChoice は選択待ちの状態から数える(二重に数えない)。
      if (
        event.effect.type !== 'requestChoice' ||
        event.type === 'effectRejected'
      ) {
        const counts = (metrics.effects[event.effect.type] ??= {
          realized: 0,
          notRealized: 0,
        });
        if (event.type === 'effectApplied') counts.realized += 1;
        else counts.notRealized += 1;
      }
      if (event.conflictKey !== null) resolutions.push(event);
    }
    const grouped = Map.groupBy(
      resolutions,
      (event) => `${event.hook}\u0000${event.conflictKey ?? ''}`,
    );
    for (const entries of grouped.values()) {
      if (
        entries.length < 2 &&
        entries.every(({ resolution }) => resolution === 'adopted')
      ) {
        continue;
      }
      const first = entries[0]!;
      const adoptedRuleId =
        entries.find(({ resolution }) => resolution === 'adopted')?.ruleId ??
        entries.find((entry) => entry.winnerRuleId !== undefined)
          ?.winnerRuleId ??
        first.ruleId;
      const ruleIdsInGroup = [
        ...new Set(entries.map((entry) => entry.ruleId)),
      ].sort();
      const keyKind = (first.conflictKey ?? '').split(':')[0]!;
      const key = [
        first.hook,
        keyKind,
        ruleIdsInGroup.join(','),
        adoptedRuleId,
      ].join('\u0000');
      let summary = conflicts.get(key);
      if (!summary) {
        summary = {
          hook: first.hook,
          keyKind,
          ruleIds: ruleIdsInGroup,
          adoptedRuleId,
          crossRule: ruleIdsInGroup.length > 1,
          count: 0,
          resolutions: {},
        };
        conflicts.set(key, summary);
      }
      summary.count += 1;
      total += 1;
      for (const entry of entries) {
        increment(summary.resolutions, entry.resolution);
      }
    }
  }

  function finish(
    report: SimReport,
    disabledRuleIds: readonly string[] = [],
  ): RunMetrics {
    const groups = [...conflicts]
      .sort(([leftKey, left], [rightKey, right]) =>
        right.count !== left.count
          ? right.count - left.count
          : leftKey < rightKey
            ? -1
            : leftKey > rightKey
              ? 1
              : 0,
      )
      .map(([, summary]) => ({
        ...summary,
        resolutions: sortedRecord(summary.resolutions),
      }));
    return {
      completedGames,
      avgTurnsPerGame: report.avgTurnsPerGame,
      rules: sortedRecord(
        Object.fromEntries(
          [...rules].map(([ruleId, metrics]) => [
            ruleId,
            {
              ...metrics,
              fireRate:
                completedGames === 0 ? 0 : metrics.firedGames / completedGames,
              effects: sortedRecord(metrics.effects),
              inputKinds: sortedRecord(metrics.inputKinds),
              miniGames: sortedRecord(metrics.miniGames),
            },
          ]),
        ),
      ),
      conflicts: {
        total,
        crossRule: groups
          .filter((group) => group.crossRule)
          .reduce((sum, group) => sum + group.count, 0),
        groups,
      },
      disabledRuleIds: [...disabledRuleIds].sort(),
    };
  }

  return { observe, finish };
}
