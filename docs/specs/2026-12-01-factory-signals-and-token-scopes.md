# 工場: 信号の読み取り、トークンの権限分離、自動無効化の通知

- 日付: 2026-12-01 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-01。追加のトークンと通知先は、環境変数を設定するまで存在しない)
- 関連: [software-factory-elements.md](../software-factory-elements.md) 要素 7・要素 8・要素 12、[software-factory-design.md](../software-factory-design.md) §8.2・§9(H0)、[decision-log.md](../decision-log.md) G-44、[status.md](../status.md)「CX-04 の開発者通知経路」、[2026-12-01-factory-dual-judgment.md](2026-12-01-factory-dual-judgment.md)
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ

## 1. 背景と目的 [変更不可]

工場の実行(Codex の定期実行、Claude のクラウド実行、GitHub Actions)は、本番の状態を API 経由で読む。いまは、そのための入口が足りず、トークンも 1 種類しかない。この PRD は、工場を動かす前に要る、サーバー側の土台を 3 つ作る。

1. **信号の読み取り。** 工場が本番の規模と異常を、個人の情報なしで読める。
2. **トークンの権限分離。** 外から来る文章(提案の本文など)を読む実行には、必要な操作しかできないトークンを渡せるようにする。いまのトークンは、判定の記録のほかに、確定や再審査も呼べる。
3. **自動無効化の通知。** ルールが例外で自動的に無効になったことが、開発者に届く。いまは診断ログに出るだけである(CX-04 の残件)。

## 2. ユーザー体験 [変更不可]

- 利用者に見える挙動は変えない。画面、文言、利用者への通知は変えない。
- 開発者は、いまのパイプライントークンを、これまでどおり全権限で使える。既存の CLI と skill は、設定を変えずに動く。
- ルールが自動で無効になったとき、開発者は、通知先を設定してあれば Discord で知る。設定していなければ、挙動はいまと同じである。

## 3. 受け入れ条件 [変更不可]

1. 工場が、本番の規模と異常を表す数字を、API で読める。返す内容に、利用者を特定できる情報(表示名、メール、提案の本文、トークン)を含めない。
2. 権限を絞ったトークンを、追加で設定できる。設定しなければ、挙動はいまと変わらない。
3. 権限を絞ったトークンでは、許された操作しか通らない。許されていない操作は、状態を変えずに拒否される。どのトークンでどの操作が通るかを、テストで固定する。
4. いまのパイプライントークンで通る操作は、すべてこれまでどおり通る。
5. ルールが自動で無効になったとき、通知先が設定されていれば、1 回だけ通知が出る。通知の失敗は、無効化そのものを妨げない。通知先が設定されていなければ、外への通信は起きない。
6. DB の変更は、追加だけである。古い版のサーバーに戻しても、DB は壊れない。
7. `pnpm verify` が通る。

## 4. スコープ外 [変更不可]

- 自動無効化の条件を変えること(観察期間。別の PRD)。
- 画面のエラーの収集、利用者の報告フォーム、サーバーの例外の保存(別の PRD)。
- 本番での秘密の設定、本番への出荷。
- 通知先を Discord 以外に増やすこと。
- 利用者に見える画面、文言、通知の変更。

## 5. 詳細仕様 [変更可・記録必須]

細部は確定ではない。よりよい案があれば変えて、実装記録に残す。

### 信号の読み取り

- 既存の運用の集計(`funnel` / `metrics` / `activity` など)で足りるものは、新しく作らない。足りないものだけを足す。何が既存で、何を足したかを、実装記録に表で残す。
- 工場が最初に要る数字は次のとおり。期間を指定できるものは、日ごとの合計で返す。
  - 利用者の数(登録済み、匿名)、セットの数(完走、中断)、提案の数(状態ごと)
  - 審査待ち、実装待ち、PR 待ちの件数と、いちばん古いものの経過時間
  - ルールの数(有効、無効、淘汰)、ルールごとの例外の件数、自動で無効になったルールの一覧と理由
  - 2 ベンダーの照合の件数(一致、ずれ、未確定)
- 動いているサーバーの版(commit の SHA)を、認証なしの `/health` か、信号の API で返す。出荷のあとの確認が使う。

### トークンの権限分離

- 権限は、少なくとも次の 3 つに分ける。名前と分け方は、実装で見直してよい。
  - **全権限**: いまのパイプライントークン。
  - **判定の記録**: Claude の側の審査の実行が使う。判定すべき提案の一覧の取得と、Claude の側の判定の記録だけができる。確定、SPEC の承認と修正、再審査、ジョブの遷移、ルールの有効化と無効化はできない。
  - **読み取り**: 日次報告と監視が使う。信号と照合の一覧を読むだけで、何も書けない。提案の本文は読めない。
- トークンは、環境変数で渡す(既存の方式に合わせる)。追加の変数が空なら、その権限のトークンは存在しない。
- 権限の判定は、入口ごとの許可の一覧として 1 か所にまとめる。新しい入口を足したときに、既定で全権限だけが通るようにする(許可の書き忘れが、権限の広がりにならないようにする)。
- トークンの値は、ログにも応答にも出さない。比較は、時間差で漏れない方法で行う(既存の実装に合わせる)。

### 自動無効化の通知

- 通知先は、環境変数の Discord の webhook の URL とする。空なら通知しない。
- 通知には、ルールの ID と名前、無効になった理由、例外の件数、時刻を含める。利用者を特定できる情報は含めない。
- 同じ無効化で 2 回通知しない。サーバーの再起動をまたいでも重複しない。送信に失敗したら、あとで送り直せるように、未送信の記録を残す。
- 開発者が手で無効にした場合は、通知しない。

### 2 ベンダーの審査の積み残し(同じ領域なので、あわせて直す)

- 再審査に戻したあと、Claude の再記録より先に開発者が確定すると、統計が「再審査に戻した」のまま残る(完了レビューの N-1)。
- `2026-12-01-factory-dual-judgment.md` の実装記録の API の一覧に、`amend-spec` が `factory:` の actor を拒否することを足す(N-2)。
- 「遮断を決めた層」の表示(`detectionBlockingLayer`)が、判定(`finalizeDetection`)と食い違わないことを、総当たりのテストで縛る(N-3)。

## 6. 技術設計メモ [参考]

- 既存の運用の集計: `packages/server/src/operations/`、`ops.ts`、`ops-dashboard.ts`。
- トークンの検査と入口: `packages/server/src/app-server.ts`(`ADMIN_PIPELINE_TOKEN`)。
- 自動無効化: `packages/server/src/rules/`(`auto_incident`)。既存の通知の runbook は `docs/runbooks/production-alerting.md`。CI と本番デプロイの Discord 通知は、GitHub Actions の側にある。
- 2 ベンダーの照合: `packages/server/src/pipeline/dual-judgement.ts`、`dual-repository.ts`。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- 既存の運用の集計の入口が、どのトークンで読めるか。提案の本文や表示名を返している入口がある場合、読み取りのトークンでは読めないようにする。
- 未送信の通知を、いつ送り直すか(次の自動無効化のとき、起動時、一定の間隔)。
- `/health` に版を出すか、信号の API にだけ出すか。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: d68dbb3574955a772dcc44b04834728baa605b1d(`d68dbb3 docs: add the factory PRD for signals, token scopes and auto-disable alerts`)

### 実装の概要

#### トークンの権限分離

- 権限は `full`(全権限)/ `judge`(判定の記録)/ `read`(読み取り)の 3 つ。トークンは環境変数で渡す。
  - `ADMIN_PIPELINE_TOKEN`: いまのまま。全権限。
  - `ADMIN_PIPELINE_JUDGE_TOKEN`: 判定の記録。空(未設定または空文字)なら存在しない。
  - `ADMIN_PIPELINE_READ_TOKEN`: 読み取り。空なら存在しない。
- 起動時の検査(`admin/token-scopes.ts` の `scopedAdminTokensFromEnvironment`): 32 文字未満、3 つのうちどれかが同じ値、`ADMIN_PIPELINE_TOKEN` なしで追加のトークンだけを設定、のどれかで起動を止める。エラーの文言に値は入れない。追加の変数が空なら、この検査は何もしない(いまと同じ)。
- 入口ごとの許可は `packages/server/src/admin/token-scopes.ts` の `SCOPED_ROUTE_PERMISSIONS` の 1 か所にまとめた。Bearer で守られた入口は `ADMIN_ROUTES` に列挙し、3 つのハンドラ(`handleAdminRules` / `handleAdminDualJudgement` / `handleAdminScreening`)と新しい信号の入口は、どれも `authorizeAdmin(request, response, route, fullToken)` を通る。許可の一覧に載っていない入口は、全権限のトークンだけが通る。
- 判定の順は、いまと同じ「未設定なら 503 → トークンが一致しなければ 401 → 許されない入口なら 403 `forbidden` → メソッドが違えば 405」。403 は本文を読む前、サービスを呼ぶ前に返すので、状態は変わらない。
- 比較は、既存と同じ SHA-256 のハッシュ同士の `timingSafeEqual`。設定済みのトークンはすべて比較する(どの種類に一致したかで時間が変わらないように)。トークンはログにも応答にも出さない。

#### 入口ごとの権限の表

| 入口 | full | judge | read |
|---|---|---|---|
| `GET /admin/pipeline/screening` | 通る | 403 | 403 |
| `POST /admin/proposals/:id/check` | 通る | 403 | 403 |
| `POST /admin/proposals/:id/judge`(`record_ai` と 2 つの確定) | 通る | 403 | 403 |
| `POST /admin/proposals/:id/approve-spec` | 通る | 403 | 403 |
| `POST /admin/proposals/:id/amend-spec` | 通る | 403 | 403 |
| `GET /admin/pipeline/next` | 通る | 403 | 403 |
| `GET /admin/pipeline/jobs/:id` | 通る | 403 | 403 |
| `POST /admin/pipeline/jobs/:id/update` / `fail` / `retry` | 通る | 403 | 403 |
| `GET /admin/pipeline/side-judgements/pending` | 通る | **通る** | 403 |
| `POST /admin/proposals/:id/side-judgement` | 通る | **通る** | 403 |
| `GET /admin/pipeline/reconciliations` | 通る | 403 | 403 |
| `GET /admin/pipeline/reconciliations/stats` | 通る | 403 | **通る** |
| `POST /admin/proposals/:id/reopen` | 通る | 403 | 403 |
| `GET /admin/rules/:id`、`POST /admin/rules/:id/enable` / `disable` | 通る | 403 | 403 |
| `GET /api/admin/rules/priority`、`/api/admin/conflict-events`、`/api/admin/sets/:id/snapshot` | 通る | 403 | 403 |
| `GET /admin/factory/signals`(新設) | 通る | 403 | **通る** |

- 表は `admin/token-scopes.test.ts` で、実装の表を読まずに書き下した期待と照らし、全入口 × (トークンなし / 知らないトークン / judge / read / full) を HTTP で叩いて固定した。拒否したときにサービスが 1 回も呼ばれないことも確かめる。追加のトークンを設定しないときは、judge / read の値で全入口が 401 になる(いまと同じ)ことも確かめる。
- **judge のトークンでの `side-judgement` の記録は、照合を走らせる。** 設定 `dual_judgement_auto_confirm` が `on` なら、照合の一致によってサーバーが自動確定する(G-41)。これは呼び出し側の操作ではなくサーバーの処理だが、judge のトークンが確定の引き金になりうることは残る。いまは設定が「切」なので起きない。
- 管理画面(`/admin`、`/admin/api/*`)は、Google のログインと Basic 認証のセッションで守られていて、Bearer トークンを使わない。この表の対象外で、変えていない。

#### 既存の運用の集計の入口と、利用者・提案の本文を返すもの(§7 の 1 つ目)

- `funnel` / `metrics` / `activity` / `status` / `dashboard` は、`ops.ts` の CLI だけで、HTTP の入口はない(本番の DB に直接つないで読む)。トークンで読める入口はなかったので、`GET /admin/factory/signals` を新しく作った。集計の SQL は既存の定義(日本時間の日付、完走は 3 ゲーム以上)に合わせ、既存の関数の返り値の形は変えていない。
- 応答の型を読んで確かめた、利用者を特定できる情報や提案の本文を返す入口(どれも全権限のトークンだけが通る。管理画面はセッション認証):

| 入口 | 返すもの |
|---|---|
| `GET /admin/pipeline/screening` | 提案の名前と本文、作者の `userId`、注入検査の入力文 |
| `GET /admin/pipeline/side-judgements/pending`(judge も通る) | 提案の名前と本文、作者の `userId`、注入検査の signals |
| `GET /admin/pipeline/reconciliations` | 提案の名前と本文、L3 の理由と証拠(本文の抜き出し)、判定の理由、SPEC(元の本文を含む) |
| `GET /admin/pipeline/next`、`GET /admin/pipeline/jobs/:id` | 提案の名前、SPEC(元の本文を含む) |
| `POST /judge`・`approve-spec`・`amend-spec` の応答 | 判定の行(SPEC を含む) |
| CLI `ops status` / `ops dashboard` | 審査待ち・実装待ちの提案の名前 |
| CLI `ops list-appeals` | 異議の本文 |
| 管理画面 `/admin/api/proposals`、`/admin/api/users` | 提案の本文、表示名など |

- judge のトークンは、Claude の審査に本文が要るので、`side-judgements/pending` で提案の本文と作者の `userId` を読める。`userId` は判定には要らないが、応答の形を変えないために、そのまま返している(下の「設計側に相談したい点」2)。

#### 信号の読み取り

- `GET /admin/factory/signals?days=N`(N は 1〜31、既定 7)。今日(日本時間)を含む直近 N 日を日ごとに集計する。範囲外の `days` は `400 invalid_days`。
- 実装: `operations/signals-repository.ts`(SQL)と `operations/signals.ts`(期間と版)。`persistence.signals` として持つ。表は作らない。

| 返す数字 | 既存か新設か |
|---|---|
| 利用者の数(登録済み・匿名、いまの総数) | 新設(管理画面の overview にもあるが、トークンで読める入口がなかった) |
| 日ごと: 新しい利用者の数、登録した数(`registered_at`) | 新設(`activity` の `newUsers` は期間の合計だけ) |
| 日ごと: 始まったセット、完走したセット、中断したセット | 定義は既存の `activity` / `metrics` と同じ。日ごとの分け方は新設 |
| 提案の数(状態ごと、いまの総数) | 既存の `status` と同じ数え方。HTTP は新設 |
| 日ごと: 投稿された提案の数 | 新設(`funnel` は期間の合計だけ) |
| 審査待ちの件数といちばん古いものの経過時間 | 件数は既存(`status.queue.screening.total`)。経過時間は新設。名前は返さない |
| 実装待ち(`queued`)・実装中・PR 待ち(`pr_open`)・有効化待ち(`merged`)の件数といちばん古いものの経過時間 | 件数は既存(`status.pipeline.byPhase`)。経過時間は新設 |
| ルールの数(有効・無効・淘汰)と、無効の理由ごとの数 | 一部既存。`metrics.rules.active` は同じ数え方だが、無効の数はなく、`removed` は `rule_eliminations` から数える。信号では `rules.status` で 3 つを数え、無効の理由ごとの数を足した |
| 期間内の、ルールごとの例外の件数(種類ごと、セットの数) | 新設 |
| 日ごと: ルールの例外の件数 | 新設 |
| いま自動で無効になっているルールの一覧(ID、公開名、無効にした時刻、例外の総数、例外の種類とフックの名前)。例外は、通知の記録に引き金の例外が残っていればそれ(`source: "trigger"`)、なければ最新の例外(`source: "latest"`)(M-5) | 新設 |
| 自動無効化の通知の未送信(`pending`)と打ち切り(`failed`)の件数(`ruleDisableAlerts`、M-9) | 新設 |
| 日ごと: 2 ベンダーの照合の件数(結果ごと) | 新設 |
| 2 ベンダーの照合の集計(一致・ずれ・未確定・自動確定・ずれた割合・照合なしの確定) | 既存の `dual stats` をそのまま `reconciliationStats` に入れる |
| 動いているサーバーの版(`version`、commit の SHA) | 新設 |

- 返さないもの: 表示名、メール、`user_id`、`google_sub`、トークン、提案の名前と本文。テストで、これらの値が応答の JSON に含まれないことを確かめる。ルールの名前は返す(公開済みのルールの名前で、図鑑に出ている)。例外の詳細(`rule_incidents.detail`)は返さず、フックの名前(`beforePlay` など)だけを返す。詳細を作る経路は 3 つあり(ルールの実行の例外 `rulePortForSet`、読み込みの失敗 `availableRules`、効果の却下 `room/reducer.ts` の `reportRuleIncidents`)、3 つ目は効果の却下の中身(カードや席の情報)を JSON で入れるため。

#### 自動無効化の通知

- 通知先: 環境変数 `RULE_ALERT_DISCORD_WEBHOOK_URL`。空なら、記録も送信もしない(`RuleDisableAlerter` を作らない)。`https://discord.com/api/webhooks/...`(`discordapp.com`、`ptb.` / `canary.` も可)の形でなければ、ログ `rule_alert_webhook_invalid`(値は出さない)を出して通知なしで起動する。
- 流れ: `RuleRegistryService.recordIncident` のトランザクションの中で呼ばれる `onAutoDisable` で、表 `rule_disable_alerts` に未送信の行を入れる(outbox)。コミットのあとで送る(`setImmediate`)。送れたら `sent`。失敗したら `pending` のまま、回数と固定の符号(`http_404`、`timeout`、`network` など)を残す。送り直しは、起動時、5 分ごと、次の自動無効化のとき。20 回失敗したら `failed` にして送り直しをやめる。
- 同じ無効化を 2 回送らない: 行は `(rule_id, disabled_at)` で一意。送信は同時に 1 本だけ走らせる(走っている間に呼ばれたら、終わってからもう 1 周)。`sent` の行は再起動のあとも送らない。
- 記録の失敗(DB の例外)は `onAutoDisable` の中で握りつぶしてログ `rule_alert_enqueue_failed` に出す。無効化は巻き戻らない。
- 本文: ルールの ID と名前、理由(例外の種類とフックの名前)、例外の件数(その時点のルールの例外の総数)、時刻(日本時間)。例外の詳細の本文は、表にも本文にも入れない(上の信号と同じ理由)。本文の中の Markdown の記号(リンク、太字、ネタバレ、コード、見出し、メンションや絵文字の形、`https:` の自動リンク)はバックスラッシュでエスケープし、改行と制御文字は空白にする。`flags` に SUPPRESS_EMBEDS を付けて、リンクの埋め込みを出さない(M-3)。
- 送信は `redirect: 'error'` で転送を追わない。通知先の URL は、利用者情報つき(`https://user:pw@...`)と既定以外のポートを不正として扱う(M-4)。
- 停止処理(SIGTERM)では、新しい送信を始めず、送信中の 1 件の完了を最大 5 秒待ってから DB を閉じる(A-1)。`allowed_mentions: { parse: [] }` でメンションを効かせない(ルールの名前は提案に由来するため)。
- 開発者が手で無効にした場合(`disable`)は、`onAutoDisable` を通らないので通知しない(テストで確かめた)。

#### 2 ベンダーの審査の積み残し

- **N-1**: `stats()` で、最新の照合のあとに再審査に戻し、その後(最後の再審査の境界より後)に確定の行がある提案は、結果ごとの集計(`byOutcome` と `proposals`)から外し、`confirmedWithoutReconciliation.count` に足す。応答の形は変えていないので、`packages/pipeline` の `dual stats` の表示はそのまま使える。照合の一覧(`list`)は、戻す前の照合を `reopenedAfter: true` のまま返す。
- **N-2**: `amend-spec` は、もともと `actor()` の検査で `factory:` の actor を拒否していた(`400 invalid_spec_amendment`)。テストがなかったので `service.test.ts` に足し、[2 ベンダーの PRD](2026-12-01-factory-dual-judgment.md) の API の一覧の下に 4 つの入口の拒否の符号を書いた。
- **N-3**: `injection/detector-blocking-layer.test.ts` で、L0(2)× L1 の hard(2)× L3 の判定(clean / suspicious / injection × 証拠の確認 2 + error)× L2(3 つのフラグ)の 448 通りを総当たりし、`detectionBlockingLayer` が null になるのは `finalizeDetection` が pass のときだけで、層ごとの判定(L0・L2・suspicious・未確認の injection は `block_soft`、L1 の hard・確認済みの injection は `block_card`)と一致することを縛った。食い違いはなかったので、実装は変えていない。

#### 追加した DB(`CREATE TABLE IF NOT EXISTS` の追加だけ。既存の表・列は変えていない)

| 表 | 列 | 用途 |
|---|---|---|
| `rule_disable_alerts` | `id`, `rule_id`, `rule_name`, `incident_id`, `incident_type`, `incident_hook`(フックの名前だけ), `incident_count`, `disabled_at`, `status`(`pending`/`sent`/`failed`), `attempts`, `last_error`(固定の符号), `sent_at`, `created_at`。一意: `(rule_id, disabled_at)`。索引: `(status, id)` | 自動無効化の通知の outbox |

- 表は起動時に必ず作る(通知先が未設定でも空の表ができる)。行は通知先が設定されているときだけ入る。古い版のサーバーはこの表を読まない。

#### 文書

- `docs/epics/E07-codex-pipeline.md` §2.3 に、信号の入口とトークンの権限を 1 項目足した。
- `docs/runbooks/production-alerting.md` に「4. ルールの自動無効化の通知」を足した。
- `docs/specs/2026-12-01-factory-dual-judgment.md` に N-2(`factory:` の actor の拒否の符号)と N-1(統計の数え方)を追記した。

### 置いた仮定

裁定してほしい順に並べる。

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| 読み取りのトークンは、照合の一覧(`GET /admin/pipeline/reconciliations`)を読めない。読めるのは信号と `reconciliations/stats` だけ | 照合の一覧は、提案の名前と本文、L3 の証拠(本文の抜き出し)、判定の理由、SPEC(元の本文)を返す。PRD の「読み取り: 照合の一覧を読む」と「提案の本文は読めない」が両立しないので、本文を読ませないほうを取った。日次報告に要る「ずれて確定待ちの件数」は、`reconciliationStats.byOutcome.mismatch.unresolved` で読める | 一覧も読ませるなら、本文・理由・証拠・SPEC を抜いた射影を新しく作り、許可の一覧に足す |
| 版(`version`)は、Fly がマシンに渡す環境変数 `FLY_IMAGE_REF`(`registry.fly.io/daifugo-together:<label>`)の label から取る。deploy.yml は `--image-label <head_sha>` で出荷しているので、label が commit の SHA になる。SHA の形(16 進 7〜40 文字)でなければ null | workflow と Dockerfile は変えられない(Dockerfile は `.git` を含めず、SHA を渡していない)。Fly の実行時の環境変数なら、変更なしで読める | **本番の `FLY_IMAGE_REF` の実際の形は確かめていない(本番に触れないため)。** 形が違えば `version` は null になるだけで、ほかは壊れない。出荷のあとに `/admin/factory/signals` の `version` が SHA になっているかを開発者が確かめる |
| 版は `/health` には出さず、信号の API にだけ出す | E13 §2.5 が `/health` の本文を `{"status":"ok"\|"draining","db":"ok"}` と決めている。出荷のあとの確認は、読み取りのトークンで信号を読めばよい | `/health` にも出すなら、E13 の改訂と、外形監視の keyword(`"db":"ok"`)が残ることの確認が要る |
| 権限を絞ったトークンを、`ADMIN_PIPELINE_TOKEN` なしで設定したら起動を止める。3 つのうち同じ値があっても止める | 全権限のトークンがないと、パイプラインの入口そのものが作られない。同じ値だと、どの権限か決められない。既存の `ADMIN_PIPELINE_TOKEN` も、短い値で起動を止めている | 起動を止めずに、ログを出して無視する形にもできる |
| 通知先の URL の形が正しくないときは、起動を止めずに、ログを出して通知なしで動く | 通知の設定の誤りで、遊べなくなるのを避ける | 起動を止めたいなら、`bin.ts` の 1 か所を `throw` にする |
| 通知先が設定されていない間に起きた自動無効化は、あとで設定しても送らない(行を残さない) | PRD の「設定していなければ、挙動はいまと同じ」。あとで設定した瞬間に古い通知が大量に届くのを避ける | 設定前の分も送るなら、常に行を残し、送信だけを設定で切り替える |
| 送信が成功してから「送信済み」と記録するまでの間にサーバーが落ちると、再起動のあとでもう一度送る(少なくとも 1 回届く、の方を取った) | 送る前に「送信中」と記録すると、落ちたときに 1 回も届かない場合ができる。この間は数ミリ秒で、二重に届いても害は小さい | 二重を完全に避けるなら、届かない可能性を受け入れて「送信中」の状態を足す |
| 送り直しは、起動時、5 分ごと、次の自動無効化のとき。20 回失敗したら `failed` にしてやめる(§7 の 2 つ目) | Discord の一時的な失敗(429、5xx)は数分で戻る。webhook が消された(404)ときに、5 分ごとに送り続けるのを 100 分ほどで止める | 回数と間隔は `RULE_DISABLE_ALERT_MAX_ATTEMPTS` と `bin.ts` の 1 か所 |
| 通知の「例外の件数」は、無効にした時点でのルールの例外の総数(全期間、全種類) | 自動無効化の条件(24 時間に 3 セット)の数より、開発者が見る総数のほうが役に立つと考えた | 条件と同じ数にするなら、`enqueue` の SQL を `distinctIncidentSetsSince` と同じにする |
| 待ち行列の「いちばん古いものの経過時間」は、提案・ジョブの作成(`created_at`)からの時間 | `updated_at` はフェーズの途中の更新でも動くので、「その状態に入ってから」の時刻として使えない。状態に入った時刻の記録はない | PR が開いてからの時間がほしければ、ジョブの遷移の時刻を記録する列が要る |
| 「登録済み」は `google_sub` があること、日ごとの「登録した数」は `registered_at` で数える | 管理画面の overview と同じ定義 | — |
| 再審査に戻したあと、照合し直す前に確定した提案(N-1)は、結果ごとの集計から外して「照合なしの確定」に数える | その提案のいまの回には照合がない。「照合なしで確定された提案の数」(Claude の判定が届く前に確定された分)と同じ意味になる。応答の形を変えずに済む | 別の欄(例: `reopenedThenConfirmed`)に分けるなら、`ReconciliationStats` と `dual stats` の表示に 1 項目足す |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| 読み取りの権限から、照合の一覧を外した(上の仮定 1) | 提案の本文を読ませないため |
| 権限の名前は `full` / `judge` / `read`。環境変数は `ADMIN_PIPELINE_JUDGE_TOKEN` / `ADMIN_PIPELINE_READ_TOKEN` | 既存の `ADMIN_PIPELINE_TOKEN` に揃えた |
| 許されない入口は `403 forbidden` を返す(トークンが一致しないときの 401 と分ける) | 呼び出し側が「トークンが違う」と「権限が足りない」を見分けられるように |
| 信号の期間は「今日を含む直近 N 日」(1〜31)で指定する。任意の開始日・終了日は受けない。結果は 30 秒使い回す(完了レビュー M-1) | 工場の用途(日次報告・監視)には足りる。処理時間は `days` ではほとんど変わらない。時間を決めているのは、全期間の走査(利用者・提案・ルールの総数、自動無効化の一覧)と、照合の集計(`dual stats`)の照合 1 件ごとの問い合わせである。ゲームと同じプロセスの SQLite で同期に走るので、続けて呼ばれても DB を読まないよう、30 秒のキャッシュで抑えた。索引の追加と、集計の SQL 化は積み残し |
| 通知の本文は日本語で、時刻は日本時間 | 開発者向けで、既存の運用の集計も日本時間で区切っている |

### 検証

- 環境: Node v26.5.0(fnm)、pnpm 11.17.0。`pnpm install --frozen-lockfile` のあと `pnpm verify` を実行。
- `pnpm verify` の結果(format:check / lint / lint:design / typecheck / test / build がすべて成功、終了コード 0)。テストの末尾:

```
 Test Files  191 passed (191)
      Tests  1499 passed (1499)
```

- 追加したテスト:
  - `packages/server/src/admin/token-scopes.test.ts`(7 件): 書き下した権限の表と実装の表の一致、許可の一覧に載っていない入口は全権限だけ、HTTP で全入口 × 5 種のトークン(拒否ではサービスを呼ばない)、追加のトークンを設定しないときは judge / read の値で全入口が 401、環境変数の読み込み(空は存在しない扱い、短い値・重複・全権限なしで起動を止め、文言に値を出さない)、トークンから権限を決める。
  - `packages/server/src/operations/signals.test.ts`(6 件。完了レビューの対応で 2 件追加: 「M-5・M-9: 引き金になった例外の記録があればそれを返し、未送信と打ち切りの通知の件数を返す」「M-1: 30 秒のあいだは結果を使い回し、DB を読まない」): 実 SQLite で、日ごとの集計・現在の件数・待ち行列の経過時間・ルールの例外・自動で無効になったルールを確かめ、表示名・トークン・`google_sub`・`user_id`・提案の名前と本文・例外の詳細の JSON の中身が応答に含まれないこと。`days` の検査。日本時間の日付の区切り。`FLY_IMAGE_REF` からの版の取り出し。
  - `packages/server/src/alerts/rule-disable-alerts.test.ts`(15 件。完了レビューの対応で 4 件追加: 「M-4: 転送 (302) を追わず、1 回の送信を 1 リクエストに保つ」「M-3: ルールの名前の Markdown を無害にし、リンクの埋め込みを出さない」「A-1: 停止のときは送信中の 1 件の完了を待って送信済みにし、新しい送信を始めない」「A-1: 送信が終わらなければ、待つ時間を過ぎたら停止を続ける」。M-4 の URL の検査は「空や Discord 以外の URL は通知先にしない」に追加): 例外の詳細からフックの名前だけを取り出す、自動無効化で 1 回だけ送る、失敗しても無効化は残り、あとで送り直す、記録の失敗で無効化が巻き戻らない、再起動(同じ DB ファイルを開き直す)をまたいで送信済みは送らず未送信だけを送る、手で無効にしたときは送らない、同時に 1 本だけ走る、上限の回数で送り直しをやめる、URL の検査、本文(メンションを効かせない・利用者の情報なし・日本時間)、失敗の符号に URL を出さない。
  - `packages/server/src/pipeline/dual-judgement.test.ts`(2 件): N-1 の再現(先に失敗することを確かめてから直した)と、照合し直したら新しい照合で数えること。
  - `packages/server/src/injection/detector-blocking-layer.test.ts`(2 件): N-3 の総当たり。
  - `packages/server/src/pipeline/service.test.ts`(既存のテストに足した): N-2(`amend-spec` が `factory:` の actor を拒否する)。
- 既存のテストの期待値は変えていない(緩めたものはない)。`service.test.ts` の既存のテスト 1 件に、N-2 の確認を足しただけ。
- ローカルの動作確認: 一時 DB(scratchpad)と、その場で作った乱数のトークン 3 つで、ビルド済みのサーバー(`packages/server/dist/bin.js`)を起動した。`FLY_IMAGE_REF` には仮の値(`registry.fly.io/daifugo-together:<着手時点の SHA>`)を渡した。結果: `/health` は `{"status":"ok","db":"ok"}`(いまと同じ)。`/admin/pipeline/screening` は full 200 / judge 403 / read 403、`side-judgements/pending` は full 200 / judge 200 / read 403、`reconciliations/stats` は full 200 / judge 403 / read 200、`/admin/factory/signals` は read で 200(`version` に仮の SHA が入る)。サーバーのログにトークンの値が出ていないことを確かめた。通知先は設定せずに起動した(外への送信は起きない)。Discord への実際の送信はしていない(送信はテストで差し替えた)。
- 本番の API・DB・`fly`・パイプラインのトークンには触れていない。

### 積み残し・提案

- **設計側に相談したい点**
  1. 読み取りのトークンに照合の一覧を読ませるか(仮定 1)。読ませるなら、本文・理由・証拠・SPEC を抜いた一覧を作る必要がある。日次報告の「ずれて確定待ちの提案」を ID つきで載せたいなら、こちらが要る。
  2. judge のトークンで読める `side-judgements/pending` が、作者の `userId` を返している。Claude の審査には要らない。応答の形を変えないために、今回はそのままにした。外すと Codex の側(同じ形の `screening`)とずれるので、判断を仰ぎたい。
  3. judge のトークンでの `side-judgement` の記録は、自動確定が「入」のとき、照合の一致による確定の引き金になる(G-41 の設計どおり)。注入で Claude の実行が乗っ取られたとき、Claude の判定を Codex と一致させることで確定まで進められる、という経路は残る(Codex の判定と一致したときだけなので、単独では通せない)。
- **[変更不可] への提案**: 受け入れ条件 5 の「1 回だけ通知が出る」には例外がある。送信が成功してから「送信済み」と記録するまでの間にプロセスが止まると、再起動のあとでもう一度送る。窓は送信の往復時間ぶん。停止処理が送信の完了を待たずに DB を閉じていたため、完了レビュー(A-1)を受けて、停止のときは送信中の 1 件を最大 5 秒待つようにした(待ち切れない場合と、異常終了の場合は残る)。設計側の裁定は「承認」(0 回より 2 回のほうが目的に合う)。
- **本番で使い始める前に、開発者が行う設定**
  1. 判定の記録のトークン: 32 文字以上の乱数を作り、本番サーバーの secret `ADMIN_PIPELINE_JUDGE_TOKEN` に設定する(`fly secrets set`。値は履歴やチャットに残さない)。同じ値を Claude の審査の実行の環境に渡す。`ADMIN_PIPELINE_TOKEN` とは別の値にする(同じだと起動が止まる)。
  2. 読み取りのトークン: 同じ手順で `ADMIN_PIPELINE_READ_TOKEN` に設定し、日次報告と監視の実行の環境に渡す。
  3. 設定のあと、それぞれのトークンで、許された入口が 200、許されない入口が 403 になることを確かめる(例: 読み取りのトークンで `GET /admin/factory/signals` が 200、`GET /admin/pipeline/screening` が 403)。
  - **注意(M-8)**: 追加のトークン(`ADMIN_PIPELINE_JUDGE_TOKEN` / `ADMIN_PIPELINE_READ_TOKEN`)の設定を誤ると(32 文字未満、ほかのトークンと同じ値、`ADMIN_PIPELINE_TOKEN` なし)、サーバーが起動しない。本番は 1 台構成なので、ゲームが止まる。設定の前に値を確かめ、設定の直後に `/health` が 200 を返すことを確かめる。
  4. 自動無効化の通知: [production-alerting.md](../runbooks/production-alerting.md) §4 の手順で、本番サーバーの secret `RULE_ALERT_DISCORD_WEBHOOK_URL` を設定する。ログに `rule_alert_webhook_invalid` が出ていないことを確かめる。実際の通知を試すには、自動無効化を起こす必要があり、本番では試せない。
  5. 出荷のあと、`GET /admin/factory/signals` の `version` が、出荷した commit の SHA になっていることを確かめる(仮定 2。null なら `FLY_IMAGE_REF` の形が想定と違う)。
- **残した制限**
  - 照合の一覧は、読み取りのトークンでは読めない。
  - 通知は、まれに二重に届くことがある(仮定のとおり)。
  - 待ち行列の経過時間は作成からの時間で、その状態に入ってからの時間ではない。
  - 信号の集計の索引の追加と SQL 化(M-1)。いまは 30 秒のキャッシュで抑えている。
  - M-5 の引き金の例外は、通知の記録の `disabled_at` とルールの `updated_at` が一致するときだけ使う。無効のあいだにルールの名前や説明が更新されると(`updateMetadata`)、最新の例外(`source: "latest"`)に戻る。
  - M-6(完了レビュー): N-3 の総当たりのテストが固定している入力(動かしていない入力がある)。今回は直さない。
  - M-7(完了レビュー): judge のトークンでの、Claude の判定の記録し直し。今回は直さない。
  - 完了レビューの Minor のうち、M-1・M-2・M-3・M-4・M-5・M-8・M-9・A-1 は対応済み(上の各節と検証に記録)。
  - 送信に失敗して `pending` のまま残った通知は、通知先を外して、あとで設定し直すと、そのときに送られる(古い通知が遅れて届く)。気になる場合は、設定し直す前に `rule_disable_alerts` の `pending` の行を確かめる。
- **触っていないもの**: 依頼の制約により、`docs/status.md`・`docs/decision-log.md`・dev-state(`STATUS.md` と plans)は更新していない。`.github/workflows/`・`scripts/`・`packages/sim` は変えていない。push・main への取り込み・PR の作成はしていない。
