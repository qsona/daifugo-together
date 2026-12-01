# 工場: ルールの区分の機械判定と、2 つずつのシミュレーション

- 日付: 2026-12-01 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-01。受け入れ条件 5 の「28 本」は、実際には 29 本だった)
- 関連: [software-factory-elements.md](../software-factory-elements.md) 要素 5・要素 11、[software-factory-design.md](../software-factory-design.md) §5.5、[2026-08-29-simulation-suite-split.md](2026-08-29-simulation-suite-split.md)
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ

## 1. 背景と目的 [変更不可]

工場は、人間の承認を 3 段階で手放す。G2 では、新しい語彙を使うルールと、既存のルールと競合するルールだけを開発者が承認する。どのルールがそれに当たるかは、モデルの判断や実装した側の申告ではなく、決定的なスクリプトが決める。

この PRD は、その判定の道具を作る。

1. シミュレーションの CLI で、「対象のルールと、もう 1 本」を指定して回せるようにする。発動した回数と、ゲームの長さを出力させる。
2. ルールの PR を、「定型 / 新しい語彙 / 競合 / 意味の変更」のどれかに分けるスクリプトを作る。

## 2. ユーザー体験 [変更不可]

- 利用者に見える挙動は変えない。
- 既存のルールの PR の検査(`rule-pr.yml`)と差分ガードの合否は、この PRD では変えない。いま通る PR は通り、いま落ちる PR は落ちる。

## 3. 受け入れ条件 [変更不可]

1. シミュレーションの CLI で、対象のルールと、指定したもう 1 本のルールだけを有効にして回せる。既存の指定(新しいルールだけ、全ルール)は、これまでどおり動く。
2. シミュレーションが、ルールごとの発動した回数と、ゲームの長さ(手数)を、機械で読める形で出力する。既存の出力を読んでいる処理は壊れない。
3. 区分のスクリプトは、同じ入力に対して、いつも同じ区分を返す。モデルを呼ばない。
4. 区分のスクリプトは、語彙を、SPEC の宣言ではなく、ルールが実際に登録したフックと、シミュレーションで実際に出した効果から調べる。
5. いま main にある 28 本のルールそれぞれについて、「そのルールだけが新しい」とみなして区分を出せる。その結果(区分ごとの本数と、競合が記録された組み合わせの数)を、実装記録に載せる。これは、競合の基準を決める材料になる。
6. スクリプトは、GitHub に何も書かない(コミットステータス、コメント、ラベルを付けない)。結果は、標準出力とファイルに出す。
7. 定期実行や `push` で動くワークフローを、新しく足さない。
8. `pnpm verify` が通る。

## 4. スコープ外 [変更不可]

- 区分の結果を、マージの可否に使うこと(マージのジョブ、コミットステータスへの書き込み)。別の PRD で扱う。
- 差分ガード(`scripts/diff-guard.mjs`)と `rule-pr.yml` の変更。稼働中のルール供給が使っているので、別の PRD で、出荷まわりの変更として扱う。
- 変異テスト、AI による試遊。
- 契約(`packages/core/src/rules/contract.ts`)の語彙の変更。

## 5. 詳細仕様 [変更可・記録必須]

要素 11 の「区分の判定」を出発点にする。細部は確定ではない。よりよい案があれば変えて、実装記録に残す。

| 区分 | 条件(初期) |
|---|---|
| 意味の変更 | 既存のルールで、フック、効果、エンジン機能の宣言が、main の版から変わっている |
| 新しい語彙 | main にあるどのルールも使っていない効果、フック、入力の種類、ミニゲーム、エンジン機能を使っている |
| 競合 | 有効なルールと 2 つずつ組み合わせたとき、競合の解決が 1 件でも記録された。または、片方の発動の割合やゲームの長さが、単独のときから大きく変わった。または、不変条件の違反が出た |
| 定型 | 上のどれにも当たらない |

- 複数の区分に当たるときは、表の上にあるものを優先する。当たった条件は、すべて出力に残す。
- 「承認済みの語彙」の一覧は持たない。main にあるルールが使っている語彙を、そのつど数える。
- 審査が指摘した「重複や類似」は、この PRD では入力にしない(スクリプトは、リポジトリの中身だけで動く)。
- 「大きく変わった」のしきい値は、28 本の実測を見て初期値を置く。置いた値と根拠を、実装記録に残す。
- 2 つずつの組み合わせは、1 組あたり 20 ゲームを初期値とする。28 本との組み合わせが、CI の 10 分の枠に収まるかを測り、結果を実装記録に載せる。
- 判定が時間内に終わらなかった組み合わせがあれば、その PR は「競合」として扱う(安全側)。
- 出力は JSON とする。区分、当たった条件、根拠(どのルールとの組み合わせで何が起きたか)、使った語彙の一覧を含める。

## 6. 技術設計メモ [参考]

- シミュレーションの CLI: `packages/sim/src/cli.ts`(`--mode invariants|ai-smoke`、`--configuration both|new-only|all`、`--rule`)。
- 契約の語彙: `packages/core/src/rules/contract.ts` の `EFFECT_TYPES`、`RULE_HOOK_NAMES`、`RULE_INPUT_KINDS`、`MINI_GAME_IDS`、`ENGINE_FEATURES`。語彙の同期は、型ガード、パリティのテスト、ハッシュの固定で、機械的に強制されている。
- 競合の解決と記録: エンジンの競合キーと `conflict_events`(`docs/epics/E09-priority-popularity.md`)。シミュレーションの中で競合の解決を数えるには、エンジンが解決の事実を返す箇所を使う。
- 全ルールの 1,000 ゲームが約 70 秒、という実測がある(`2026-08-29-simulation-suite-split.md`)。
- スクリプトの置き場所は `scripts/` を想定している。ルールの PR の検査と同じく、PR のコードを実行することになるので、秘密を必要としない形にする。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- SPEC の宣言と `rule.ts` の実際の使用が一致することを、既存の検査が強制しているか。強制していない前提で書いた。
- シミュレーションの中で、ルールが出した効果を、ルールごとに数えられるか。数えられなければ、数えるための出力をシミュレーションに足す。
- 「入力の種類」と「ミニゲーム」は、20 ゲームの中で一度も現れないことがある。実行時に現れなかった語彙を、どう拾うか(登録の情報から拾える範囲を確かめる)。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: a1c1a9e04a1641b70c23bc22a7cf10b7cadab848

### 作ったもの

| 対象 | 内容 |
|---|---|
| `packages/core/src/sim/simulate.ts` | `SimulateOptions.observe`(省略可)を足した。セットの開始と各遷移の結果(状態とイベント)を渡すだけで、進行と `SimReport` は変えない。理由は「置いた仮定」の 2 行目 |
| `packages/sim/src/metrics.ts`(新規) | 遷移を観測して、ルールごとの発動・効果・選択の要求と、競合の解決を数える |
| `packages/sim/src/runner.ts` / `cli.ts` | `--configuration pair --with <ruleId>` を足した。各 run に `metrics` を足した。既存の指定・seed・キーは変えていない |
| `packages/sim/src/classify.ts`(新規) | 語彙の収集と、区分を決める純粋な関数 `classifyRule` |
| `packages/sim/src/classify-cli.ts`(新規) | シミュレーションを回して区分を出す CLI。`--rule`(PR 1 本)と `--all`(全ルール) |
| `package.json` / `packages/sim/package.json` | `pnpm rules:classify` / `pnpm --filter @daifugo/sim classify` |

置き場所は、PRD が想定した `scripts/` ではなく `packages/sim` にした(詳細仕様の変更を参照)。

#### シミュレーションの CLI(受け入れ条件 1・2)

```sh
# 対象のルールと、もう 1 本だけを有効にする(新設)
pnpm --filter @daifugo/sim start -- --mode invariants --rule r0001-eight-cut --with r0005-eleven-back --configuration pair --games 20 --seeds 1
# 既存の指定はそのまま(new-only / all / both。--mode ai-smoke も pair に対応)
pnpm --filter @daifugo/sim start -- --mode invariants --rule r0017-q-bomber --configuration new-only --games 20 --seeds 1
```

出力は従来の `{ mode, newRuleId, games, seeds, runs, violations }` に、`pair` のときだけ `withRuleId` が加わる。`runs[]` の各要素に `metrics` を足した(既存のキーと `report` の中身は変えていない)。並びはルールの id 順に固定するので、`--rule A --with B` と `--rule B --with A` は同じ結果になる。

```jsonc
"metrics": {
  "completedGames": 20,          // gameEnded の数
  "avgTurnsPerGame": 95.15,      // report.avgTurnsPerGame と同じ値(ゲームの長さ)
  "rules": {
    "r0001-eight-cut": {
      "firedGames": 20,          // ruleFired が出たゲームの数
      "fireRate": 1,             // firedGames / completedGames
      "firings": 68,             // ruleFired の数(発動した回数)
      "effects": { "clearField": { "realized": 68, "notRealized": 0 } },
      "inputKinds": {},          // 選択の要求の、ルールが受け取る RuleInput の kind ごとの件数
      "miniGames": {}
    }
  },
  "conflicts": {
    "total": 0,                  // conflict_events と同じ基準の組の数
    "crossRule": 0,              // そのうち 2 本以上が関わった組
    "groups": [ { "hook": "afterPlay", "keyKind": "turnOrder", "ruleIds": ["..."], "adoptedRuleId": "...", "crossRule": true, "count": 1, "resolutions": { "adopted": 1, "deduped": 1 } } ]
  },
  "disabledRuleIds": []          // 実行の途中でエンジンが無効にしたルール
}
```

#### 区分のスクリプト(受け入れ条件 3〜6)

```sh
# PR 1 本(main と比べる)。結果は標準出力と --out のファイル。GitHub には何も書かない
pnpm rules:classify -- --rule r0040-new-rule --base-ref origin/main --out classification.json
# 全ルールを「そのルールだけが新しい」とみなして区分する(受け入れ条件 5)
pnpm rules:classify -- --all --out classification-all.json
```

指定: `--games 20`(seed 1 つあたりのゲーム数)/ `--games-per-set 3` / `--seeds 1` / `--time-budget-ms 540000`(`--rule` のみ)/ `--fire-rate-delta 0.3` / `--turns-ratio 0.1` / `--conflict-basis cross-rule|server-definition` / `--rules-root` / `--out`。

`--base-ref` は、`git show <ref>:./<rule>/rule.ts` で main の版を読み、`node:module` の `stripTypeScriptTypes` で型を外して `packages/rules/dist/.classify-base/<commit>/` に書いてから読み込む(dist なので git の管理外。Node が ExperimentalWarning を標準エラーに出す)。ref にルールがなければ新しいルール(`existing: false`)とみなす。

`--rule` の出力:

```jsonc
{
  "schemaVersion": 1,
  "settings": { "games": 20, "gamesPerSet": 3, "seeds": 1, "seedPrefix": "classify", "thresholds": { "fireRateDelta": 0.3, "turnsRatio": 0.1, "conflictBasis": "cross-rule" }, "timeBudgetMs": 540000, "baseRef": "origin/main" },
  "ruleId": "r0001-eight-cut",
  "category": "conflict",            // semantic-change | new-vocabulary | conflict | routine
  "categoryLabel": "競合",
  "existing": true,                  // main にあるか。--base-ref なしは null
  "conditions": [                    // 当たった条件をすべて残す(区分は表の上を優先)
    { "category": "conflict", "kind": "invariant-violation", "detail": "...", "withRuleId": "r0009-miyako-ochi" }
  ],                                 // kind: base-unavailable | vocabulary-changed | new-vocabulary | conflict-resolution | fire-rate-shift | game-length-shift | invariant-violation | rule-disabled | timed-out
  "vocabulary": {                    // 使った語彙と、その出どころ(registered | observed | source)
    "hooks": { "afterPlay": ["registered"] },
    "effects": { "clearField": ["observed", "source"], "forceRank": ["observed", "source"] },
    "inputKinds": {}, "miniGames": {}, "engineFeatures": {}
  },
  "single": { "completedGames": 21, "avgTurnsPerGame": 100.1, "fireRate": 1, "violations": [], "disabledRuleIds": [] },
  "pairs": [                         // 有効な各ルールとの組み合わせの根拠
    { "withRuleId": "r0002-kaidan", "timedOut": false, "completedGames": 21,
      "avgTurnsPerGame": { "pair": 99.0, "rule": 100.1, "with": 105.2 },
      "fireRate": { "rule": { "pair": 1, "single": 1 }, "with": { "pair": 0, "single": 0 } },
      "conflicts": { "serverDefinition": 0, "crossRule": 0, "crossRuleResolutions": {}, "examples": [] },
      "violations": [], "disabledRuleIds": [] }
  ],
  "timing": { "elapsedMs": 55000, "timedOut": false }   // 時刻に依存する値はここだけ
}
```

`--all` の出力は `{ schemaVersion, settings, summary, rules: [上の区分 × 本数], timing: { elapsedMs, perTargetMs } }`。`summary` は区分ごとの本数、基準を変えたときの本数(`alternatives`)、組み合わせ(向きによらず 1 回)ごとの集計。終了コードは、区分にかかわらず 0(使い方の誤りと読み込みの失敗だけが非 0)。

### 置いた仮定

裁定してほしい順。

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| 「競合の解決が 1 件でも記録された」は、**2 本以上のルールが関わった解決**だけを数える(サーバーの `conflict_events` と同じまとめ方で、関わったルールが 2 本以上の組)。`conflict_events` と同じ基準は `--conflict-basis server-definition` で選べ、`--all` では両方の本数を出す | `conflict_events` の基準は、1 本のルールの中の `superseded` や、`forceRank` の `condition-unmet` も記録する。これは 2 本の相互作用ではない | 既定を変えるだけ。実測では、どちらの基準でも区分の本数は同じだった |
| 競合の解決と、ルールごとの効果・選択の要求を数えるために、エンジンに観測だけのフック `SimulateOptions.observe` を足した(`packages/core` の変更はこれだけ) | `simulate()` は遷移のイベントを外に出さない。さらに `requestChoice` は解決のイベントが出ない(`previewChoice` の経路で選択待ちになる)ので、選択待ちの状態から数えるしかない | 外すと効果と競合を数えられない。進行には影響しないので、外しても既存の結果は変わらない |
| 区分の判定は、本番の 1 セットと同じ **3 ゲーム × 7 セット = 21 ゲーム**で回す(`--games 20` を 3 で割って切り上げ)。シミュレーションの CLI の `pair` は、既存と同じ 1 セット 1 ゲームのまま | 1 セット 1 ゲームでは、前のゲームの結果を見るルール(都落ち、下剋上、大富豪の余裕、ギロチン時計、ランクカード交換など)が一度も発動しない。1 セット 1 ゲームで測ったとき、29 本中 13 本が、単独で 5 つの seed(各 20 ゲーム)のどれでも一度も発動しなかった | `--games-per-set 1` で 20 ゲームちょうどにできるが、そのときは上のルールの相互作用が見えない |
| 語彙は、「登録したフックと `meta.engineFeatures`」「シミュレーションで出した効果と選択の要求」に、**コンパイル後のコードに書かれた語彙の文字列**を足した和で数える。SPEC は読まない | 21 ゲームでは一度も出ない効果がある(SPEC と比べると 5 本で一部が未観測)。未観測を見逃すと、新しい語彙を定型に誤る(危ない側)。文字列の誤検出は、承認が増える側に倒れる | 文字列を外すと、まれな効果やミニゲームを新しい語彙として拾えないことがある |
| `meta.engineFeatures` は宣言だが、エンジンが実際に読む登録情報なので、実際の使用として数える | エンジン機能は宣言で有効になり、ほかに使用を知る手段がない | なし |
| 「意味の変更」は、対象の語彙 5 種(フック・効果・入力の種類・ミニゲーム・エンジン機能)を main の版と比べ、1 つでも増減があれば当たる。main の版も同じ seed の単独と、同じ相手との組み合わせで観測する。main にあるのに読み込めなければ意味の変更とする(安全側) | PRD の条件(フック・効果・エンジン機能)に、入力の種類とミニゲームを足した。どちらも効果の中身なので | 観測は乱数で揺れるが、コードの文字列も足しているので、コードを変えていない限り差は出にくい |
| main の語彙は、対象以外の、読み込めた全ルール(PR の head にあるもの)から数える | 差分ガードにより、ルールの PR は自分のディレクトリしか変えられない。ほかのルールは main と同じ | 差分ガードが緩むと、head のほかのルールが main と違いうる |
| 単独の実行の違反と、実行の途中でエンジンがルールを無効にしたこと(単独では無効にならず、組み合わせで初めて無効になったもの、または単独で無効になったもの)も、競合の条件に入れた(安全側) | PRD の表には「単独で壊れる」区分がない。無効になると、それ以降の観測が欠けて、競合や語彙を数え落とす | 外すと、r0006 が定型に戻り、r0017 の組み合わせの根拠が発動の割合だけになる |
| 時間の上限は対象 1 本あたり 540 秒(PR の検査の 10 分から準備の時間を引いた)。上限を超えて回せなかった組み合わせは「時間切れ」として競合にする。1 回のシミュレーションの途中では止めない | 同期で回るので途中で打ち切れない。1 回は 1 秒前後。無限ループは既存の 1 セット 10,000 手の上限で止まる | 時間切れの判定だけは時計に依存する。決定性の比較からは除いた(時刻に依存する値は `timing` にだけ入れた) |
| 発動の割合は、`ruleFired` イベントが出たゲームの数で数える(`SimReport.ruleFiredCounts` は使わない) | 1 セット 3 ゲームのとき、割る数(完走したゲームの数)が report にない。`gameEnded` と `ruleFired` から自前で数えた | なし |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| スクリプトの置き場所を `scripts/` ではなく `packages/sim/src/classify*.ts` にした。呼び出しは `pnpm rules:classify` | シミュレーションの runner と型を共有でき、テストを型つきで書ける。秘密は使わない(git は読むだけ) |
| 「大きく変わった」を、発動の割合は**単独との差が 0.3 より大きい**、ゲームの長さは**組み合わせの平均手数が、2 本それぞれの単独の平均手数の範囲から 10% より外に出た**、と置いた | 根拠は検証の「しきい値の根拠」。長さを単独の範囲で見るのは、手数を減らすルールを足せば短くなるのは当然で、2 本のどちらの単独とも違う長さになったときだけを相互作用とみなすため |
| 不変条件の違反は、組み合わせの run の違反(既存の `simulationViolations` と同じ: 不変条件・ルールの例外・完走 0)で数えた | 既存の CI と同じ基準にした |
| 競合の根拠の `conflictKey` は、カード id などを落とし、種類(`field`、`turnOrder`、`cards` など)だけを残した | キーにカード id が入り、出力が膨らむため |

### 検証

- Node v26.5.0(fnm の 26.5.0。シェルの既定は v24 だったので PATH を切り替えた)、pnpm 11.17.0
- `pnpm verify`: `packages/sim/dist` と `packages/rules/dist` を消してから実行し、exit 0(format / lint / design lint / typecheck / test / build)。テストは `Test Files 186 passed (186)` / `Tests 1459 passed (1459)`
- 既存の指定: `--mode invariants --rule r0017-q-bomber --configuration new-only --games 20 --seeds 1` が exit 0。出力のキーは `mode, newRuleId, games, seeds, runs, violations`、`report` のキーも従来どおり(`runs[]` に `metrics` が増えただけ)
- 意味の変更: r0001 の `rule.ts` に一時的に `reverseTurnOrder` を足してビルドし、`--rule r0001-eight-cut --base-ref HEAD` を回すと `semantic-change`(`effects: +[reverseTurnOrder] -[]`)になった。戻して同じ指定で回すと、`existing: true` で意味の変更には当たらなかった
- テスト: `packages/sim/src/classify.test.ts`(区分の判定、語彙、決定性、時間切れ、無効化、集計)と `runner.test.ts`(pair、指標、選択の要求の観測、無効化の観測)を足した
- `--mode ai-smoke --rule r0001-eight-cut --with r0005-eleven-back --configuration pair --games 2 --seeds 1`: exit 0、違反 0、AI の着手 82

#### 全ルールの区分(受け入れ条件 5)

main にあるルールは **29 本**だった(PRD の 28 本は書いた時点の数と思われる)。20 ゲーム(3 ゲーム × 7 セット = 21 ゲーム)、seed 1 つ、`pnpm rules:classify -- --all`。

| 区分 | 本数 | ルール |
|---|---|---|
| 意味の変更 | 0 | 全ルールを新しいとみなしたので当たらない |
| 新しい語彙 | 6 | r0018 ブラックマーケット(入力 `player`)、r0020 9-リバース(効果 `reverseTurnOrder`)、r0029 リアルボンバー(ミニゲーム `bomb_throw_15`、入力 `miniGameResult`)、r0031 2択クイズ(ミニゲーム `binary_quiz_race`、入力 `miniGameMultiResult`)、r0033 ギロチン時計(フック `afterPass`、入力 `integer`)、r0038 Q解き(効果 `clearSuitBinding`) |
| 競合 | 7 | r0001、r0006、r0007、r0008、r0009、r0017、r0037 |
| 定型 | 16 | 残り |

組み合わせ(向きによらず 1 回、406 組):

| 条件 | 組の数 |
|---|---|
| 2 本が関わる競合の解決が 1 件以上 | **0** |
| `conflict_events` と同じ基準で 1 件以上 | 1(r0001 × r0009。解決のイベントに関わるのは r0009 の `forceRank` の `condition-unmet` だけだが、r0009 の単独では出ず、r0001 と組んだときだけ出る) |
| 発動の割合の差 > 0.3 | 5 |
| ゲームの長さが単独の範囲から 10% 超 | 1 |
| 不変条件の違反 | 1(r0001 × r0009。後述) |
| 単独では無効にならないルールが、組み合わせの途中でエンジンに無効にされた | 5(すべて r0017 が無効になった。後述) |
| 時間切れ | 0 |

単独の実行で違反が出たルール、単独で無効になったルールは 0 本。

基準を変えたときの本数(`summary.alternatives`): `conflict_events` 基準でも同じ(新しい語彙 6 / 競合 7 / 定型 16)。発動の割合と長さを見ず、解決・違反・無効化だけで見ると、新しい語彙 6 / 競合 6 / 定型 17。

**「競合の解決が 1 件でも記録されたら」だけを当てはめると、競合になるのは 0 本**(2 本が関わる基準)。`conflict_events` 基準でも当たるのは r0001 と r0009 の 2 本だけ。いまの 29 本のどの 2 本も、21 ゲームの中で、同じ時点に同じキーの効果を出さなかった。

競合になった 7 本の根拠(新しい語彙が優先されたルールの組み合わせも含む):

| 組み合わせ | 条件 | 内容 |
|---|---|---|
| r0001 8切り × r0009 都落ち | 不変条件の違反 | `invalid-effect: r0009-miyako-ochi:afterPlay:condition-unmet` が 2 件。8切りで上がった人が最低順位に固定され、都落ちの `when` つき `forceRank` が条件不成立になる。エンジンとしては仕様どおりの解決だが、既存の `invalidEffectProblems` は `detail.reason` のある `effectRejected` をすべて違反に数える(積み残しを参照) |
| r0006 2ジョーカーオールマイティ × r0017 Q-ボンバー | 無効化 | r0017 が途中で無効になった |
| r0007 スペ3返し × r0037 アーサー | 発動の割合 | r0007 が 0 → 0.429 |
| r0008 しばり × r0017 Q-ボンバー | 無効化・発動の割合 | r0017 が途中で無効になり、1 → 0.667 |
| r0017 Q-ボンバー × r0020 9-リバース | 無効化・発動の割合 | r0017 が途中で無効になり、1 → 0.286(r0020 は新しい語彙が優先) |
| r0017 Q-ボンバー × r0033 ギロチン時計 | 無効化・発動の割合・長さ | r0017 が途中で無効になり、1 → 0.667、平均手数 66(単独 75.6 / 81.7)(r0033 は新しい語彙が優先) |
| r0017 Q-ボンバー × r0037 アーサー | 無効化 | r0017 が途中で無効になった |
| r0037 アーサー × r0038 Q解き | 発動の割合 | r0038 が 0.524 → 0.143 |

r0017 の無効化の原因: 3 人が上がって 1 人だけ残った局面で Q を出すと、Q-ボンバーは残った 1 人に `requestChoice` を返す。この要求は、選択待ちに入る前の下見(`previewChoice`)の中で却下され、エンジンが `port.disableRule` でルールを無効にする。下見の結果のイベントは捨てられるので、遷移のイベントにも `executionIssues` にも残らず、既存の `simulationViolations` にも出ない。シミュレーションは 1 つの port をすべてのセットで使うので、それ以降の全セットで発動しなくなる。本番では port がセットごとなので、そのセットの残りで発動しなくなると思われる(未確認)。

#### 所要時間(手元の Apple Silicon、Node 26.5.0)

- `--all`(29 本の単独 + 406 組。キャッシュして 1 回ずつ回す): 最終版で 484.1 秒と 474.3 秒(無効化の検出を足す前の 2 回は 445.6 秒、438.2 秒)
- PR 1 本ぶん(自分と他 28 本の単独 + 28 組)の実測の合計: 最大 66.6 秒、平均 59.8 秒、最小 52.1 秒(`timing.perTargetMs`)
- `--rule <id> --base-ref main`(main の版の単独と 28 組も回す)の実測: r0017 76.5 秒、r0001 86.8 秒、r0029 91.7 秒。どれも `existing: true` で、意味の変更には当たらなかった
- いずれも 10 分の枠に収まる。GitHub Actions のマシンでの時間は未確認
- いずれも 10 分の枠に収まる。GitHub Actions のマシンでの時間は未確認

#### しきい値の根拠

同じルールを単独で、別々の seed 5 つで 21 ゲームずつ回し、seed の間の差(ルールを足さなくても出る揺れ)を 29 本 × 10 組 = 290 組で測った。組み合わせは単独と同じ seed で回すが、カードの動きが 1 つ変わるとそれ以降の乱数の使われ方が変わるので、この揺れが比べる相手になる。

| 値 | 中央値 | 95% | 最大 | 1 本の外れ値を除いた最大 |
|---|---|---|---|---|
| 発動の割合の差 | 0 | 0.143 | 0.714(r0017) | 0.238(r0027) |
| 平均手数の比の差 | 2.2% | 6.3% | 34.8%(r0017) | 8.5%(r0023) |

外れ値の r0017 Q-ボンバーは、seed `noise:3` の 3 セット目以降、一度も発動しなかった。原因は上に書いた無効化で、seed の揺れではない(いまは無効化として別の条件で拾う)。これを除いた最大を超える値として、発動の割合 0.3、長さ 10% を置いた。実測の 406 組での感度:

| 発動の割合の差 > | 0.1 | 0.15 | 0.2 | 0.25 | 0.3 | 0.35 | 0.4 |
|---|---|---|---|---|---|---|---|
| 当たる組の数 | 45 | 30 | 22 | 11 | 5 | 3 | 2 |

| 単独の範囲から外れた割合 > | 0 | 2% | 5% | 10% | 15% |
|---|---|---|---|---|---|
| 当たる組の数 | 100 | 35 | 7 | 1 | 0 |

(どちらの表も最終版の `--all` の結果。長さは区分の関数と同じ式で、`組の平均手数 < 単独の小さいほう × (1 − x)` または `> 大きいほう × (1 + x)` に当たる組を数えた)

#### SPEC と実際の使用(未決事項 7-1)

既存の検査は、SPEC の `hooks` / `effects` と `rule.ts` の一致を強制していない(前提どおり)。実測で食い違いがあった:

- SPEC にあるが登録していないフック: r0003 の `onGameStart`、r0008 の `afterFieldClear`
- SPEC にない効果を出している: r0005 と r0008 の `announce`、r0026 の `requestChoice`
- SPEC にあるが 21 ゲームで観測されず、コードの文字列でも拾えない効果: r0008 の `setMemory`。`rule.ts` を確かめると `setMemory` を使っておらず(縛りは履歴から求めている)、SPEC が古い。文字列の拾い漏れではない

未決事項 7-2(効果をルールごとに数えられるか)は、数えるための観測を足した(上記)。7-3(現れなかった入力の種類とミニゲーム)は、登録の情報からは拾えない(フックの登録とエンジン機能の宣言しかない)ので、コードの文字列で補った。

#### 決定性(受け入れ条件 3)

`--all` を 2 回、別々のプロセスで回し、`timing` を除いた JSON を比べた。最終版で 2 回(484.1 秒、474.3 秒)回し、SHA-256 がどちらも `b0221a61e7013d9f9997598eba4783111850c151740875a96abf77e49bd23c67` で、バイト単位で一致した(`cmp` で差なし)。無効化の検出を足す前の版でも、2 回の結果が一致していた。

また、`--rule r0017-q-bomber --base-ref main` の出力から `settings`・`timing`・`existing` を除いたものは、`--all` の r0017 の結果と一致した(キャッシュを使う `--all` と、PR 1 本の経路が同じ根拠を出す)。区分の関数はモデルも時計も使わない。時計に依存するのは、時間切れ(上限を超えたとき)だけ。

### 積み残し・提案

- **既存の不変条件 `invalid-effect` の誤検出の疑い。** `simulate.ts` の `invalidEffectProblems` は、`forceRank` の `when` が成り立たなかったとき(`condition-unmet`)も違反に数える。r0001 × r0009 で出た。エンジンの挙動は変えていない。release の全ルールのシミュレーションでも、同じ並びが起きれば落ちうる。判断をお願いしたい
- **競合の解決は、いまの 29 本ではほぼ起きない。** 「解決が 1 件でも」だけを基準にすると、G2 で競合として承認に回るルールは 0 本になる。発動の割合・長さ・無効化を入れると 7 本(うち 2 本は上の誤検出の疑い、4 本は r0017 の無効化が関わる)。基準を決める材料として、`--all` の `summary.alternatives` を見てほしい
- **選択の要求の下見で却下されると、ルールが黙って無効になる(エンジンの挙動。変えていない)。** r0017 Q-ボンバーで実際に起きている(原因は上記)。イベントも `executionIssues` も残らないので、既存の CI のシミュレーションと本番のインシデント記録(`onRuleIncident`)のどちらにも出ないと思われる(本番側は未確認)。区分のスクリプトは `port.disabledRuleIds()` を読んで「無効化」として拾う。既存の `simulationViolations` に足すと、いま通るルールの PR が落ちうる(PRD §2 に反する)ので、足していない。判断をお願いしたい
- r0017 の要求そのもの(1 人しか残っていないときに選択を求める)はルールの不具合とも言える。ルールの修正は、この PRD の範囲外なので手を付けていない
- 区分の結果をマージに使うこと、`rule-pr.yml` への組み込みはスコープ外なので手を付けていない。組み込むときは、ルールの PR の検査と同じ秘密なしのジョブで `pnpm rules:classify -- --rule <dir> --base-ref origin/main --out ...` を回せばよい(`actions/checkout` は `fetch-depth: 0` か、main の取得が要る)
- [変更不可] への提案: 受け入れ条件 5 の「28 本」は、いまは 29 本。また、競合の基準が「解決が 1 件でも」だけだと、上のとおり実質的に効かない。発動の割合と長さの条件を基準に含めるかを決めてほしい
