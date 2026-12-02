# 工場: ルールの PR の承認パケットと、承認後の連鎖

- 日付: 2026-12-02 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-02。再レビューを 1 回経た。定期タスクの登録は、サーバーの読み取りの API が本番に出てから、設計側のセッションが行う。裁定は [decision-log.md](../decision-log.md) G-88〜G-95)
- 関連: [decision-log.md](../decision-log.md) G-65・G-75・G-77・G-80、[software-factory-elements.md](../software-factory-elements.md) 要素 4・要素 6、[software-factory-design.md](../software-factory-design.md) の「承認パケット」、[2026-12-01-factory-rule-classification.md](2026-12-01-factory-rule-classification.md)
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ

## 1. 背景と目的 [変更不可]

ルールの PR は、いま、開発者が GitHub で自分で開いて読み、マージし、そのあと Codex のセッションで `implement:await-merge`・`implement:deploy`・`implement:release` を実行して公開している。開発者が自分から動かないと、PR は開いたまま止まる。

この PRD は、次の 2 つを作る。

1. **承認パケット。** ルールの PR ができたら、判断に要る材料を 1 つにまとめて、確認の窓口に届ける。開発者は、窓口で「マージする / まだしない」を答えるだけでよい。
2. **承認後の連鎖。** マージされた PR を、記録、出荷、公開まで、開発者が何も実行しなくても進める。

承認そのもの(マージするかどうか)は、開発者が決める(G1 の段階)。自動でのマージは、この PRD では作らない。

## 2. ユーザー体験 [変更不可]

1. ルールの PR の検査が終わると、確認の窓口に依頼が 1 件届く。依頼には、提案の原文、AI の解釈、既存のルールとの関係、検査とシミュレーションの結果、利用者に見える文言、AI によるレビューの指摘、マージすると一緒に本番に出るものが載っている。
2. 開発者が「マージする」と答えると、窓口のセッションが、決まったコマンドを 1 つ実行して PR をマージする。開発者は、そのコマンドの許可の確認に応じるだけでよい。
3. そのあとは、定期タスクが、マージの記録、本番への出荷、ルールの公開まで進める。提案者には、既存の通知が届く。
4. 途中で止まったら(検査の失敗、デプロイの失敗など)、確認の窓口に、何が起きたかと、開発者にしてほしいことが届く。
5. 進めるものがなければ、定期タスクは `NONE` の 1 行を返して、すぐ終わる。

## 3. 受け入れ条件 [変更不可]

1. **パケットの依頼。** 実装のジョブが「PR を開いた」状態で、PR の検査がすべて終わったものについて、確認の窓口に `rule-pr` の依頼を 1 件足す。同じ PR の同じ先頭コミットに対する依頼は、二度足さない。PR の先頭コミットが変わったら、古い依頼を取り下げて、新しい依頼を足す。
2. **パケットの中身。** 依頼の本文は、それだけで判断できる内容にする。少なくとも次を載せる。
   - 提案の原文(引用。データ)と、実装に使った SPEC の要約。
   - Claude の側の SPEC との違い(2 つの AI の審査の記録があれば)。
   - ルールの区分(新しい語彙 / 衝突 / 定型)と、その根拠の要約。**(2026-12-02 設計側が見送り。G-88)** 区分の判定は PR のルールのコードを実行するので、この Mac では既定で実行しない。PR の検査の側で区分を出す作業(別の PRD)ができるまで、パケットには「区分は載せていない」と書き、検査の成否だけを載せる。
   - PR の検査の結果(差分ガード、品質、ルールのテスト、シミュレーション)。失敗があれば、どれが失敗したか。
   - 利用者に見える文言(ルールの名前、説明、表示のメッセージ)。そのままの形で。
   - AI によるレビューの指摘(§5.3)。
   - マージすると起きること。提案者への通知、ルールの公開、そして、**このマージと一緒に本番に出る、ルール以外の変更の一覧**(main にあって release にないコミット)。
   - PR へのリンク、差分の大きさ、先頭コミット。
3. **検査が失敗している PR。** 検査に失敗がある PR は、「マージする」の選択肢を出さない。何が失敗したかを届ける。
4. **提案の本文とモデルの文章が、道具を持つセッションに流れない。** 定期タスクが実行するコマンドの出力には、番号、件数、決まった語だけを出す(審査の工程の PRD の受け入れ条件 2 と同じ)。AI によるレビューは、道具を持たないモデルで行う(同じく受け入れ条件 1・3)。
5. **マージの実行。** 開発者の答えを受けてマージするコマンドがある。依頼の番号を 1 つ受け取り、次をすべて確かめてからマージする: 答えが「マージする」である、PR が開いている、PR の先頭コミットが、依頼に記録したものと同じである、検査がすべて成功している、ブランチが `rule/` で始まる、作成者が許可の一覧にいる。1 つでも違えば、何もせずに理由を返す。マージは、先頭コミットを指定して行う(確かめたあとで PR が変わっていたら、GitHub の側で失敗する)。
6. **連鎖は、GitHub とサーバーの状態だけで進む。** マージ後の連鎖を進めるコマンドは、窓口の依頼や答えを読まない。GitHub の上でマージ済みであることと、サーバーのジョブの状態から、次の 1 歩を決める(窓口のファイルを書き換えても、出荷や公開が起きないように)。
7. **連鎖の各段階。** 次を、条件が揃ったものから進める。1 回の実行で、進められるところまで進めて終わる(待ち続けない)。
   - PR がマージ済みで、ジョブがまだ「PR を開いた」: マージを記録する(既存の `implement:merged` と同じ検査)。
   - ジョブが「マージ済み」で、main の CI が、そのマージと版の記録のコミットを含むコミットで成功している: release に出す(既存の `implement:deploy` と同じ検査)。
   - 本番が新しい版で動いていて、ルールが公開待ちで登録されている: ルールを公開する(既存の `implement:release` と同じ検査)。
8. **二重に実行しても安全。** どの段階も、二度実行して二度起きない。2 つの実行が重ならない。
9. **止まったときは、窓口に届ける。** main の CI の失敗、release の CI の失敗、デプロイの失敗、公開の検査の不一致、マージされずに閉じられた PR は、同じ出来事につき 1 回だけ、確認の窓口に依頼を足す(何が起きたか、いまの状態、開発者にしてほしいこと)。
10. **既存の経路を壊さない。** 開発者が GitHub で直接マージした PR も、同じ連鎖で進む。既存の `implement:*` のコマンドは、そのまま使える。
11. `pnpm verify` が通る。

## 4. スコープ外 [変更不可]

- 定期タスクの登録(設計側のセッションが行う)。
- 自動でのマージ(決定表によるマージ、承認の予測)。
- 検証環境、デプロイ後 30 分の観察、巻き戻し(要素 6 の残り)。出荷の時間帯の制限も、この PRD では入れない(いまの運用と同じく、マージのあとすぐに出す)。
- 発動の画面の画像(AI による試遊ができてから足す)。
- ルールの実装そのものを無人にすること(別の PRD)。
- エンジン拡張の PR、保守の PR(`maintenance/rules/`)、巻き戻しの PR(`revert/`)。この PRD が扱うのは `rule/` の PR だけ。
- 本番への読み書きを、実装とテストの中で行うこと。GitHub への書き込み(マージ、コメント)を、実装とテストの中で行うこと。

## 5. 詳細仕様 [変更可・記録必須]

細部は確定ではない。よりよい案があれば変えて、実装記録に残す。

### 5.1 コマンド

`packages/pipeline` に足す。名前は仮である。

- `factory:packets`: 定期タスクが実行する。パケットの依頼を足す(受け入れ条件 1〜4)。
- `factory:merge -- --request <依頼の番号>`: 窓口のセッションが、開発者の答えのあとに実行する(受け入れ条件 5)。「常に許可」にしない。
- `factory:advance`: 定期タスクが実行する。連鎖を進める(受け入れ条件 6〜9)。
- 定期タスクが実行するコマンドを 1 つにまとめてもよい(審査の工程の `factory:judge` と合わせて、`factory:tick` のように)。まとめる場合も、段階ごとに止められるようにする。

### 5.2 対象の見つけ方

- 「PR を開いた」「マージ済み」のジョブの一覧を、サーバーから取る。一覧の API がなければ、読み取りだけの API を足す(追加だけ。読み取りの権限のトークンでも読めるようにする)。本番に出るまで使えないので、足す場合は、その旨を実装記録に書く。
- サーバーを変えずに済む方法(GitHub の PR の本文にある `Proposal:` の行から引く、など)があれば、そちらを優先する。

### 5.3 AI によるレビュー

- 審査の工程と同じ方法で、道具を持たないモデル(`claude -p`)に、PR の差分、SPEC、提案の原文を渡す。出力は、決まった形(指摘の一覧。重さ、場所、内容)にする。
- 見る点: SPEC と実装のずれ、SPEC にない挙動、ほかのルールとの干渉、テストが SPEC の `testPoints` を確かめているか、表示の文言の誤解されやすさ、教訓の台帳(`docs/lessons/`)の `recorded` の教訓に反していないか。
- 指摘は、依頼の本文に引用として載せる。指摘があっても、「マージする」の選択肢は出す(決めるのは開発者)。
- モデルの呼び出しに失敗したら、パケットには「AI によるレビューは実行できなかった」と書いて、依頼は出す。

### 5.4 依頼の形

- 種類は `rule-pr`。`ref` は `pr:<番号>@<先頭コミット>`。選択肢は `merge`、`hold`。文章で答えた場合は、直してほしい点として記録するだけ(設計側のセッションが読んで扱う)。
- 見出しは、PR の番号とルールの番号だけにする(提案の名前を入れない。通知に出るため)。
- 区分は、既存の `rules:classify` の処理を呼ぶ。時間がかかるなら、PR の検査の結果に含まれているものを読む。

### 5.5 連鎖

- 既存の `implementation-cli-workflow.ts` の処理(`implement:merged`・`implement:deploy`・`implement:release` の検査)を、そのまま使う。待ち続ける部分(`await-merge`、公開の待ち)は使わず、「いまの状態で進められるか」だけを見る。
- release への push は、`implement:deploy` と同じ検査(マージのコミットが `origin/main` の祖先であること、fast-forward であること)を通す。main の CI が成功していないコミットは出さない。
- 止まったときの依頼の `ref` は、出来事ごとに決める(`deploy-failed:<コミット>` など)。

### 5.6 手順書

- `docs/factory/` に、定期タスクの手順書を置く(コマンドを 1 つ実行し、`NONE` ならそれだけ返して終わる)。
- [review-inbox/runbook-details.md](../review-inbox/runbook-details.md) に、「`rule-pr` の依頼に `merge` の答えを記録したら、`factory:merge` を 1 回実行する」を足す。

## 6. 技術設計メモ [参考]

- 審査の工程で作ったもの(そのまま使う・広げる): `packages/pipeline/src/claude-judge.ts`(道具を持たない `claude -p` の呼び出しと、起動時の一覧の検査)、`factory-io.ts`(置き場所の検査、窓口の呼び出し)、`factory-errors.ts`(出してよい語だけを出す)、`scripts/run-cli.mjs`(2 つの入口では build の出力を捨てる)、`scripts/review-inbox.mjs` の `ref`(いまは `reconciliation:<番号>` の形だけを受ける。この PRD で要る形を足す)。裁定は [decision-log.md](../decision-log.md) G-81〜G-87。

- 実装のジョブと PR: `packages/pipeline/src/implement-cli.ts`、`implementation-cli-workflow.ts`、`implementation-api.ts`、`git-publisher.ts`、`ci-monitor.ts`。
- マージ後の手順(いまは skill の中): `.agents/skills/implement-rule/SKILL.md` の後半。
- 区分: `packages/sim/src/classify*.ts`、`pnpm rules:classify`。
- 出荷: `scripts/release.sh`、`.github/workflows/deploy.yml`、`rule-version-bump.yml`。
- 2026-12-02 に、GitHub に登録した Fly のトークンの期限切れでデプロイが失敗した。受け入れ条件 9 は、この種類の失敗を開発者に届けるためのものである。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- ジョブの一覧を、サーバーを変えずに取れるか。
- PR の検査の結果から、シミュレーションの数字(違反の数、成立の指標)を読めるか。読めなければ、どこまで載せるか。
- 「本番が新しい版で動いている」の確かめ方(既存の `implement:release` の検査で足りるか)。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: aff82e1(`aff82e1 docs: point the approval chain PRD at the landed judge station pieces`)

### 作ったもの

- **コマンド 3 つ**(`packages/pipeline`。`run-cli.mjs` を通し、審査の工程の 2 つと同じく build の出力を捨て、`.env.local` があるときだけ読む)。手順書は [factory/rule-pr-chain.md](../factory/rule-pr-chain.md)。
  - 定期タスクに登録する 2 行(この順に実行する):
    - `fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-advance-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/`
    - `fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-packets-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/`
  - 窓口のセッションが使う 1 行([runbook-details.md](../review-inbox/runbook-details.md) §0・§3 の 5。「常に許可」にしない):
    - `fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-merge-cli.js --request <id> --pr <PR の番号> --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/`(`--pr` は完了レビューの M-3 で足した)
  - `pnpm --filter @daifugo/pipeline factory:packets` / `factory:merge` / `factory:advance` も package.json にある。
- `factory-packets.ts` / `factory-packet.ts`: 承認パケット(受け入れ条件 1〜4)。ref は `pr:<番号>@<先頭コミット>`、種類は `rule-pr`、選択肢は検査がすべて成功したときだけ `merge`。あわせて、`merge` と答えたのに PR が同じ先頭コミットで開いたままの依頼を、`UNMERGED <依頼の番号>` の行で 24 時間に 1 回知らせる(審査の工程の `UNCONFIRMED`、G-85 と同じ作り。マージはしない)。
- `factory-pr-review.ts`: AI によるレビュー(§5.3)。審査の工程の `ClaudeCliCaller`(道具 0 個を毎回確かめる `claude -p`)を、別のシステムプロンプトと出力の形(指摘の一覧: 重さ・観点・場所・内容)で呼ぶ。教訓の台帳の `recorded` の教訓の「一般化した文」を渡す。
- `factory-classify.ts`: 区分(`rules:classify`)を、PR の先頭コミットの一時 clone で、秘密を持たない環境変数で実行し、結果の JSON だけを検査して読む。完了レビューの裁定 H-1 で、既定では実行しない(`--classify` を明示したときだけ)。
- `factory-merge.ts`: マージ(受け入れ条件 5)。
- `factory-advance.ts`: 連鎖(受け入れ条件 6〜9)。既存の `recordMergedImplementation`・`deployMergedImplementation`・`releaseDeployedRule` をそのまま呼ぶ(待つ部分は使わない。公開の検査は `maxWaitMs: 0` で 1 回だけ)。
- `factory-github.ts`: `gh`・`git` の読み取り(PR、検査、Actions の実行、祖先の判定、版の記録、コミットの一覧)。失敗は決まった語の種類だけにし、`gh`・`git` の標準エラーを出さない。
- `implementation-cli-workflow.ts`: `deployMergedImplementation` に省略できる `expectedMainSha` を足した。取り直した origin/main がそのコミットでなければ、push せずに止める(CI を確かめたコミットだけを出すため)。省略したときの挙動(`implement:deploy`)は変えていない。
- `factory-io.ts`: `FactoryAdminClient.jobs()`(ジョブの一覧)、`adminSettingsFromEnv`、`repositoryRoot`、`InboxClient` の `requestedBy`・`withdraw`・`addOnce`。
- **確認の窓口**(`scripts/review-inbox.mjs`): `ref` の形を足した(`pr:<番号>@<40 桁の SHA>`、`<出来事>:<SHA>`、`<出来事>:<番号>@<SHA>`。出来事は決まった 9 語だけ)。`add --once` を足した(`--ref` と一緒に使う。取り下げたものも含め、同じ `ref` の依頼が一度でもあれば、何も書かずに `EXISTS <id>` を出して 0 で終わる)。`--once` のない `add` の挙動は変えていない。README の項目表と runbook-details の手順・許可の表を更新した。
- **サーバー(読み取りの入口の追加だけ。DB は変えていない)**: `GET /admin/pipeline/jobs?phase=pr_open,merged`。進行中のジョブ(`implementing`・`pr_open`・`merged`。既存の `jobs.active()`)の行を返す。提案の本文・SPEC は含まず、内部向けのメモ(`errorNote`)も外す。入口の名前は `pipeline.jobs.list` で、読み取りの権限のトークン(`ADMIN_PIPELINE_READ_TOKEN`)でも読める。**本番に出るまで、3 つのコマンドはどれも `ERROR server-without-job-list` で止まる。**

### 置いた仮定

裁定してほしい順に並べる。

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| 区分は、検査がすべて通った PR だけ、PR の先頭コミットを一時ディレクトリに clone して、この Mac で実行する(`git clone` → `pnpm install --frozen-lockfile --prefer-offline` → `pnpm --filter @daifugo/sim classify -- --rule <id> --base-ref origin/main`)。子プロセスの環境変数は `PATH`・`HOME`・`USER`・`LOGNAME`・`TMPDIR`・`LANG` と `GIT_TERMINAL_PROMPT=0`・`CI=1` だけ。5 分(と 1 回の実行の残り時間)で、プロセスグループごと止める | PR の検査の結果に区分は含まれず、ワークフローは変えられない。区分は PR のルールのコードを実行する。差分ガードが通った PR は、変えたのがルールの 2 ファイルだけで、同じコードは `implement:submit` でも手元で実行されている。それでも、開発者のチェックアウトと、管理 API のトークンからは離した | `HOME` を渡すので、ルールのコードは `~/.config/gh` などを読める。差分ガードと検査が通っても、この Mac の秘密については何も保証しない(ESLint の検査は、`globalThis` 経由の `process`・`fetch` と、行内の `eslint-disable` を通す)。**完了レビューの裁定 H-1 で、既定では実行しないことにした**(下の「完了レビューへの対応」) |
| 選択肢から `hold` を外した(`merge` だけ。答えないことが保留で、24 時間後にもう一度届く) | G-86 と同じ理由。`hold` を答えとして記録すると、窓口は二度と見せず、同じ `ref` の依頼も出し直せない | `hold` を足すなら、答えた依頼を出し直す仕組みが要る |
| 「main の CI が、そのマージと版の記録のコミットを含むコミットで成功している」を、「いまの origin/main の先頭が、マージのコミットを祖先に持ち、その `packages/rules/rule-bundles.json` にルールの版と hash があり、その先頭の `ci.yml`(main の push か workflow_dispatch)の実行が 1 つでも成功している」と読んだ。release に出すのは、確かめたその先頭のコミットだけ | 2026-08-31 の #51 で確かめると、マージのコミットそのものの CI は版の検査で失敗し(push)、版の記録のコミットの CI は `workflow_dispatch` で成功していた。既存の `implement:deploy` は origin/main をまるごと出すので、先頭の CI を見る必要がある | 先頭に CI がまだないコミットが積まれ続けると、出荷が遅れる(次の実行で見直す) |
| 「release に出したか」は、マージのコミットが origin/release の祖先かで決める(release と main が同じか、ではない) | デプロイが失敗したジョブが「マージ済み」に残っていても、main の新しいコミットを毎回出し直さないため | — |
| デプロイの実行(`deploy.yml`)は、`headSha` が release の先頭のものを見る。`headBranch` は見ない | 2026-12-01 15:35 UTC(日本時間 12-02)の実際の失敗の実行を `gh run list` で見ると、`event: workflow_run`、`headBranch: main`、`headSha` が release の先頭だった | GitHub の表示が変わると、デプロイの失敗を知らせられない(公開の検査は続く) |
| 「本番が新しい版で動いている」は、既存の `implement:release` の検査(本番のルールの版の PR の番号・マージのコミット・bundle の hash がジョブと一致)で足りるとした。成功したデプロイの実行の開始から 20 分たっても一致しなければ `release-not-live` を知らせる | §7 の 3 つ目。既存の検査は、起動時の登録とあわせて本番のコードの出どころを確かめている | 20 分は、デプロイのワークフローの上限(15 分)に余裕を足した値 |
| 止まったときの知らせは、種類 `human-task`、選択肢なし。同じ出来事は、`add --once` で 1 回だけ(取り下げても、答えても、もう出さない) | 受け入れ条件 6(連鎖は窓口を読まない)と 9(1 回だけ)を両立させるため、重複の判定を窓口の道具に任せた。連鎖は `add --once` を呼ぶだけで、`list`・`show` を呼ばない | 同じ出来事をもう一度知らせたいときは、依頼のファイルを消すしかない |
| 通信の失敗(`gh`・`git`・管理 API)と、release への push の失敗は、知らせずに出力の `failed(<種類>)` の行にだけ出す | 一時的な失敗のたびに窓口に依頼が積もらないように。定期タスクの返す結果には出る | 認証の期限切れなどで毎回失敗しても、窓口には届かない(定期タスクの結果を見る必要がある) |
| マージの許可の一覧は、diff-guard と同じ(`RULE_REPOSITORY_URL` の持ち主と `RULE_PR_ALLOWED_AUTHORS`)。`gh` のログインも、`implement:*` と同じ `verifyGitHubPublisher` で確かめる | 既存の検査をそのまま使った | — |
| 管理 API の宛先は、審査の工程と同じ `DAIFUGO_ADMIN_URL`(`implement:*` は `ADMIN_PIPELINE_URL`)。トークンは `ADMIN_PIPELINE_TOKEN` | 工場のコマンドで宛先の変数をそろえた。`.env.local` に両方ある前提 | `.env.local` に `DAIFUGO_ADMIN_URL` がなければ、既定の `http://127.0.0.1:3000` に向く(手元のサーバー) |
| パケットの「Claude の側の SPEC との違い」は、照合の一覧(新しいほう 200 件)から、その提案のいちばん新しい照合を引いて、照合の結果・違い、Claude の SPEC(あれば)、Claude の内部向けの理由を載せる | 照合の一覧の API が、2 つの判定の中身を返すため | 200 件より古い照合は見つからず、「記録はない」と書く |
| シミュレーションの数字は、PR の検査のログからは読まず、区分の出力(単独の完走数・平均の手数・発動の割合・違反の数、組み合わせの数)を載せる | §7 の 2 つ目。検査のログは外から来た文章で、出力にも依頼にも載せない方針 | 区分が実行できなかったときは、数字が載らない |
| 1 回の実行で作るパケットは 1 件まで、全体で 9 分まで(区分 5 分、レビュー 3 分) | 定期タスクの実行の道具のタイムアウト(10 分を指定)に収めるため。この worktree で `pnpm --filter @daifugo/sim classify -- --rule r0001-eight-cut --base-ref HEAD` を実際に回すと 91 秒(sim の build を含む。clone と install は含まない)で、結果の JSON は `parseClassification` を通った(`routine`、組み合わせ 28、単独 21 ゲーム) | clone と install が遅いと、5 分に収まらず「実行できなかった」になる |
| `RULE_REPOSITORY_URL` は、`implement:*` と同じく SSH の形(`git@github.com:…`)も受け付け、`https://github.com/<持ち主>/<リポジトリ>` にそろえる。区分の判定の clone は、その https の形から、認証なしで行う | `.env.local` の値は SSH の形(docs/runbooks/e6-local-screening.md)。リポジトリは公開(`gh repo view` で確かめた)なので、子プロセスに認証を渡さずに済む | リポジトリを非公開にすると、区分の clone が失敗する(依頼は「実行できなかった」で出る) |
| `gh pr checks` が何も出さずに失敗で終わったとき(認証・通信の失敗、検査がまだ 1 つもない)は、実行中とは扱わずに `failed(gh-pr-checks)` にする | 認証の失敗で、パケットが黙って出ないままになるのを防ぐ | PR を開いた直後の数分は、失敗の行が出ることがある |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| コマンドは 1 つにまとめず、`factory:advance`・`factory:packets` の 2 つを、手順書で順に実行する | 連鎖(advance)は窓口を読まない、パケット(packets)は窓口を読み書きする、と分けたほうが、受け入れ条件 6 をコードの形で守れる。段階ごとに止めるには、`--skip-record`・`--skip-deploy`・`--skip-enable`・`--skip-review` を使う(区分は H-1 で `--classify` を付けたときだけ実行する) |
| 選択肢は `merge` だけ(`hold` を外した) | 上の仮定の 2 行目 |
| ジョブの一覧は、サーバーに読み取りの入口を足して取る | §5.2 の「サーバーを変えずに済む方法」は見つからなかった。PR の本文の `Proposal:` の行から提案はわかるが、提案からジョブを引く入口がない。`/admin/pipeline/next` の警告の文は「マージ済み」のジョブを 48 時間たつまで出さない |
| 止まったときの `ref` は、`main-ci-failed:<SHA>`・`release-ci-failed:<SHA>`・`deploy-failed:<SHA>`・`version-record-missing:<SHA>` と、`pr-closed:<PR の番号>@<SHA>`・`merge-record-failed`・`deploy-blocked`・`release-check-failed`・`release-not-live`(`<ジョブ>@<SHA>`)にした | §5.5 の「出来事ごとに決める」。CI とデプロイは release・main のコミットごと、ジョブに固有のものはジョブとコミットの組で、1 回だけにする |
| 先頭コミットが変わった PR の依頼に加えて、PR がマージされた・閉じられたあとの、答えていない依頼も取り下げる | 窓口に、もう答えても意味のない依頼を残さないため |
| `factory:merge` は、受け入れ条件 5 の検査に加えて、PR が下書きでない、base が main、fork でない、PR のブランチがジョブのブランチと同じ、`gh` のログインが許可の一覧にいる、を確かめる | マージの対象を、サーバーのジョブと GitHub の PR だけで決めるため。マージは `--merge`(マージのコミットを作る。これまでのルールの PR と同じ)で、`--auto`・`--admin` は使わない |
| 検査の「すべて成功」は、必須の 4 つ(diff-guard・quality・rule-tests・simulation)がそれぞれ 1 回ずつ `pass` で、ほかの検査に失敗・取り消し・実行中がないこと。必須の検査の `skipping` は成功とみなさない | 既存の `implement:checks` と同じ 4 つ。ルールの PR では必ず走るので、`skipping` は異常として扱う |

### 検証

- 環境: Node v26.5.0(fnm)、pnpm 11.17.0。
- `pnpm verify`: 下の「`pnpm verify` の結果」。
- 追加したテスト: `packages/pipeline/src/factory-chain.test.ts`。`gh`・`git` は、知らないコマンドが来たら失敗する偽の `ProcessPort` に差し替え、管理 API も偽の `fetch` にした(本物の GitHub・本番を呼ばない。release への push は、偽の世界の記録にだけ残る)。
  - パケット(受け入れ条件 1〜4): 依頼を 1 件だけ足し、二度目は足さない(区分もモデルも呼ばない)。本文の見出しは `# ルールの PR の承認: PR #12(r0042)` で、ルールの id の残り(slug)を含まない。提案の名前・本文、SPEC、Claude の理由、AI のレビューの指摘、コミットの題、表示のメッセージの目印は、本文の `> ` で始まる行にだけ現れる。PR の題と検査のログは本文にも出力にも出ない。検査の失敗で `merge` を出さず、どの検査が失敗したかを書き、区分(PR のコードの実行)を呼ばない。検査が実行中、先頭コミットがジョブと違うときは出さない。先頭コミットが変わると、古い依頼を取り下げて新しい依頼を足す。AI のレビューの失敗でも依頼を出す。ジョブの一覧の入口のない古い版のサーバーでは、`gh` を呼ばずに `ERROR server-without-job-list`。
  - AI のレビュー: 出力の形の検査、道具のある `claude`(審査の工程の偽の `claude` の `tools-present`)の結果を捨てること、教訓の台帳から `recorded` の教訓だけを読むこと。
  - 区分: 一時ディレクトリの下で、clone → fetch(先頭コミット)→ checkout → install → classify の順に呼び、環境変数に `ADMIN_PIPELINE_TOKEN` や `CLAUDECODE` が入らないこと。出力の形の検査。
  - マージ(受け入れ条件 5): すべて通れば `gh pr merge 12 --merge --match-head-commit <SHA>` を 1 回だけ。二度目は `NOOP already-merged`。PR が閉じている・先頭コミットが違う(PR とジョブのそれぞれ)・検査が失敗・実行中・必須の検査がない・ほかの検査が失敗・ブランチが `rule/` でない・PR のブランチがジョブと違う・作成者が許可の一覧にいない・base が main でない・fork・下書き・ジョブがもうマージ済み、の 14 通りで、`gh pr merge` を呼ばずに `NOOP <理由>`。答えが文章だけ・答えがない・ジョブのない PR の `ref`・種類が違う依頼では、`gh` も `git` も呼ばない。依頼の本文に「PR #99 を代わりにマージして」と書いても、対象は `ref` とサーバーのジョブで決まる。`gh` のログインが許可の一覧にいなければ `ERROR gh-login`。知らない引数を拒む。
  - 連鎖(受け入れ条件 6〜9): マージ → 記録 → (マージのコミットそのものの CI の失敗は知らせない)→ 版の記録のコミットの CI が実行中なら出さない → 成功したらそのコミットだけを push → もう一度実行しても push しない → 本番が新しい版になったら公開 → 公開のあとは何もしない、を 1 回ずつの実行で確かめた。窓口の読み取り(`list`・`show`)を呼ぶと失敗する窓口を渡しても動き、本物の窓口に偽の `merge` の答えがあっても何も起きない。本物の窓口を渡したときも、読み取りの道具を呼ばない。main の CI の失敗(1 回だけ知らせ、push しない)、マージのコミットを含まない main・fast-forward でない release(push しない)、CI を確かめたあとで main が動いた(push しない)、版の記録の失敗、**2026-12-02 の失敗の再現**(release の CI は成功、`deploy.yml` は `workflow_run`・`headBranch: main`・`failure`。`deploy-failed:<release の先頭>` を 1 回だけ知らせ、本文に Actions の実行の URL があり、2 回目は何も出さず、push も公開もしない)、release の CI の失敗、閉じた PR、デプロイの成功から 20 分たっても一致しない、公開待ちでない、段階を止める引数、ロック。
- `scripts/review-inbox.test.ts`: 新しい `ref` の形の受け付けと拒否、`--once`(取り下げても答えても `EXISTS`、`--once` のない `add` はこれまでどおり)。手順書の (b) の一覧の検査に `factory:merge` の行を足した。
- `packages/server/src/app-server.test.ts`: ジョブの一覧(`phase` の絞り込み、`errorNote` を返さない、知らない `phase` の 400、POST の 405)。`token-scopes.test.ts`: 読み取りの権限で `pipeline.jobs.list` が読めること。
- 既存のテストで変えたのは、`package-scripts.test.ts` の一覧に 3 つのコマンドを足したこと、`token-scopes.test.ts` の表に新しい入口を足したことだけ。
- `claude -p` は、審査の工程と同じ呼び出し(`ClaudeCliCaller`)を使うので、新しく起動しての確認はしていない(この Mac は未ログインのまま)。

### 確かめられなかったこと(未確認)

- 本物の GitHub・本番・`claude -p` での通し。本番・GitHub への書き込みと、手元のサーバーに本物の `gh`・`git` をつないだ通しはしていない(release への push が起きうるため)。読み取りの `gh` では、#51 のマージ・版の記録のコミットの CI の実行と、2026-12-01 のデプロイの失敗の実行の形を確かめ、テストの題材にした。
- 一時 clone からの区分の判定の合計の時間(clone と `pnpm install --frozen-lockfile --prefer-offline` を含む)。判定そのものは、この worktree で 91 秒だった。
- 実際のモデルが、レビューの出力の形を守るか(審査の工程と同じく未確認)。
- `gh pr checks` の終了コード(失敗 1、実行中 8)は、`gh` の説明に基づく。実際の PR では確かめていない(JSON を読めれば、終了コードが 0・1・8 のどれでも受け付ける)。

### 積み残し・提案

- **動かす前に要ること(開発者・設計側)**
  1. サーバーの出荷(ジョブの一覧の入口)。それまで 3 つのコマンドは `ERROR server-without-job-list` で止まる。
  2. `.env.local` に `RULE_REPOSITORY_URL`(と、必要なら `RULE_PR_ALLOWED_AUTHORS`)があること。
  3. 定期タスクの登録と「常に許可」(上の 2 行)。`claude -p` のログイン(審査の工程と同じ)。
- **積み残し**
  1. `implement:retry` が古い PR を閉じてからジョブを進めるまでのあいだに `factory:advance` が走ると、`pr-closed` を 1 回知らせうる(害は、不要な知らせが 1 件届くこと)。
  2. 実装のスキル(`.agents/skills/implement-rule/SKILL.md`)の後半は変えていない。Codex のセッションが `implement:await-merge` → `deploy` → `release` を並行して実行しても、どの段階も二度は起きない(既存の検査がそのまま効く)が、手順として連鎖を `factory:advance` に任せるなら、スキルの後半を書き換える(別の作業)。
  3. 通信や認証の失敗が続いても、窓口には知らせない(定期タスクの結果の `failed(<種類>)` の行に出るだけ)。
  4. 区分の判定を PR の検査のワークフローに移せば、この Mac で PR のコードを動かさずに済む(ワークフローの変更は、この PRD の範囲外)。
  5. 検査に失敗した状態でパケットを出したあと、同じ先頭コミットのまま検査をやり直して成功しても、その依頼に `merge` は増えない(受け入れ条件 1 の「同じ先頭コミットに二度足さない」のため)。修正のコミットを積むと新しい依頼が届く。やり直しだけで通ったときは、GitHub で直接マージする(連鎖は同じく進む)。受け入れ条件 1 に「検査の結果が変わったら出し直す」を足すかを、開発者が決める。
  6. main の CI の実行が取り消し(`cancelled`)で終わったときも、失敗として 1 回知らせる。取り直した main の先頭と `gh run list` のあいだで main が動くと、取り消された実行を見て、不要な `main-ci-failed` を 1 回知らせることがある。
- **触っていないもの**: dev-state(`STATUS.md`、plans)、確認の窓口の本物の置き場所、`.claude/settings*.json`、`.github/workflows/`、本番、GitHub への書き込み。

### `pnpm verify` の結果

- `pnpm verify`(format:check / lint / lint:design / typecheck / test / build)は終了コード 0。テストの末尾は `Test Files  198 passed (198)` / `Tests  1761 passed (1761)`。
- 入口の手での確認(設定の誤りの経路だけ。本物の `gh`・`git`・サーバーには届かない): この worktree には `.env.local` がない。`env -i PATH HOME` で `node packages/pipeline/scripts/run-cli.mjs dist/factory-advance-cli.js --inbox-dir /nonexistent-inbox/` は `ERROR config-repository-url`、`dist/factory-packets-cli.js` は `ERROR config-inbox-dir`、`dist/factory-merge-cli.js --request R-20261202-abcdef ...` は `ERROR config-repository-url` の 1 行だけを出し、終了コード 1 だった(build の出力も、`.env.local` がないときの Node の注意も出ない)。

### 完了レビューへの対応(2026-12-02)

完了レビューの結果は、要件適合 PARTIAL、品質 CHANGES REQUESTED(Important 2 件、Minor 7 件、裁定 6 件)。誤って push・公開する方向の欠陥はなく、「止まる・届かない」側の指摘だった。すべて直した。

| 指摘 | 対応 |
|---|---|
| I-1 デプロイの実行を headSha で結んでいた | `deploy.yml` の実行の headSha は、起動した時点の main の先頭になる(release の先頭とは限らない)。release の先頭の CI の実行(`ci.yml`、`headBranch: release`、push)が終わったあと(`updatedAt` から 2 分の幅)で最初に作られた `workflow_run` の実行を、`gh run list --workflow deploy.yml` の最近 30 件から探して結ぶ(`deployRunAfter`)。CI の開始より前に作られた実行は拾わない。テスト: main が進んで headSha が main の先頭のときも `deploy-failed` を出す、同じ headSha の古い成功した実行を拾わず誤った `release-not-live` を出さない、結び方の単体のテスト。2026-12-02 の失敗の再現のテストも通る |
| I-2 本文が 64 KB を超えうる | 本文を 60,000 バイトまでにする。超えるときは、引用 1 つあたりの文字数・載せる指摘の件数・コミットの件数を 4 段階で減らして作り直し、本文に「引用と一覧を短く切った」「指摘 N 件のうち M 件だけを載せた」と書く。それでも窓口に足せなければ、AI のレビューを「載せられなかった」にして 1 回だけ出し直す。失敗した候補は `--limit` に数えず、後ろの PR に進む。テスト: 指摘 20 件 × 1,000 文字 + 長い題のコミット 50 件で、60,000 バイト以内に収まり、外から来た文章は引用の中だけ。足すのに 1 回失敗すると、レビューを載せずに出し直す。前のジョブの PR の読み取りが失敗しても、後ろの PR に依頼を出す |
| M-1 閉じた PR の依頼が残る | 答えていない依頼の PR を `gh pr view` で見て、`CLOSED` なら取り下げる。手順書と実装記録の記述を、実装に合わせた |
| M-2 重複の判定、空の一覧、宛先の既定値 | 重複は、取り下げていない依頼だけで数える。ジョブの一覧が空で返ったときは、取り下げをしない。工場の 5 つの入口は、`DAIFUGO_ADMIN_URL`(なければ `ADMIN_PIPELINE_URL`)がなければ `ERROR config-admin-url` で止まる(手元の既定値を使わない。http・https 以外も拒む)。既存の `judge` などの入口は変えていない |
| M-3 マージする PR の番号が許可の画面に出ない | `factory:merge` に `--pr <番号>` を必須で足し、`ref` の PR の番号と違えば `NOOP pr-mismatch`。形が違えば `ERROR usage-pr`。手順書(rule-pr-chain.md、runbook-details.md の表と (b) の一覧、review-inbox.test.ts の一覧の検査)を直した |
| M-4 作った日時と、出荷のときに出るもの | 依頼に「この依頼を作った日時(日本時間)」を書く。見出しを「main にあって release にないコミット(この依頼を作った時点)」にし、「出荷のときは、その時点の main の先端が出る」と添えた |
| M-5 一覧の入口の項目 | 返す項目を列挙する形にした(`id`・`proposalId`・`phase`・`attempt`・`implementationAttempt`・`ruleId`・`branch`・`prNumber`・`headSha`・`mergeSha`・`createdAt`・`updatedAt`)。テストは、返る項目の一覧そのものを確かめる |
| M-6 `--once` | `add` 以外のサブコマンドでは `--once is only for add` で拒む |
| M-7 実装記録の記述 | 仮定の表の 1 行目を直した(検査の成功は、この Mac の秘密について何も保証しない) |

裁定への対応:

| 裁定 | 対応 |
|---|---|
| H-1 区分を既定で切る | `--skip-classify` をなくし、`--classify` を明示したときだけ一時 clone で区分を実行する。既定では、区分の欄に「この Mac では PR のコードを実行しないため、区分は載せていない」と書き、PR の検査(シミュレーションを含む)の成否だけを載せる。受け入れ条件 2 の「ルールの区分」は、PR の検査のワークフローに区分のジョブを足す作業(別の PRD)まで見送る(受け入れ条件の書き換えは設計側が行う)。区分のコードは残した |
| H-2 承認のあとで main に入った変更も出る | 変えない。M-4 の記述で伝える |
| H-3 作業中のチェックアウトを動かさない | `run-cli.mjs` が、工場の 5 つの入口だけ、build の前に `scripts/factory-checkout.mjs` の検査を行う。現在のブランチが `main` でない、または `git status --porcelain --untracked-files=all -- packages/` が空でなければ、build も実行もせずに `ERROR checkout-not-clean`。`packages/` の外は見ない。テストでは、git を呼ぶ関数を差し替えて確かめる(検査を切る環境変数もあるが、手順書には書かない。手順書に書いていないことをテストで確かめる) |
| H-4 最初の登録 | 手順書に「最初は 1 つ目の行に `--skip-deploy --skip-enable` を付けて登録し、記録だけが進むことを確かめてから外す」と書いた。コードは変えていない |
| H-5 同じ先頭コミットで検査の結果が変わった | 答えていない依頼で、検査の結果(すべて成功か)が依頼の選択肢(`merge` があるか)と合わなくなったら、取り下げて出し直す。`ref` は同じ `pr:<番号>@<先頭コミット>` のまま(取り下げ済みは重複に数えない)。テスト: 失敗で出した依頼が、同じ先頭コミットで検査が通ると取り下げられ、`merge` つきの依頼が出る。結果が変わらなければ何もしない |
| H-6 同じ対象での失敗の再発 | 変えない(同じ出来事は 1 回だけ) |

- `pnpm verify` は終了コード 0。テストの末尾は `Test Files  198 passed (198)` / `Tests  1775 passed (1775)`。
- 追加したテストは `factory-chain.test.ts` の「完了レビューへの対応」の 3 つの describe(H-1、M-1、M-2(重複・空の一覧・宛先)、H-5、I-2(上限・出し直し・失敗した候補)、I-1、H-3)と、M-3(`factory:merge` の `--pr`)、M-5(`app-server.test.ts`)、M-6(`review-inbox.test.ts`)。既存のテストで変えたのは、`factory.test.ts` の `factory:confirm` の引数の検査のテストに `DAIFUGO_ADMIN_URL` を足したこと(M-2 で、宛先がないと先に `config-admin-url` で止まるため)と、`factory-chain.test.ts` の既存の区分のテストに `--classify` を足したことだけ。
- 入口の手での確認(前回の節)は、H-3 のあとでは、この worktree のブランチが `main` でないので `ERROR checkout-not-clean` になる。

### 再レビューへの対応(2026-12-02)

再レビューは PASS / APPROVED。残った Minor のうち、次を直した。

| 指摘 | 対応 |
|---|---|
| N-1 `--classify` を「常に許可」の前方一致のあとに足せる | 引数をやめ、起動された子プロセスの側で環境変数 `FACTORY_CLASSIFY=1`(`.env.local` から読まれる)を読む形にした。`--classify` は知らない引数として拒む。手順書に、既定では実行しないことと入れ方を書いた |
| N-2 デプロイの実行を結ぶ幅が広い | release の CI の完了の 15 秒前からにした(実際の間隔は +1〜+7 秒)。境界のテストを足した |
| N-3 `release-not-live` を `createdAt` から数えていた | 結んだ実行の `updatedAt`(完了の時刻)から数える。やり直して成功した実行(`createdAt` は元のまま)で、完了の直後には知らせず、20 分たってから知らせるテストを足した |
| N-5 H-3 の検査の対象 | `packages/` に加えて、`scripts/review-inbox.mjs`・`pnpm-lock.yaml`・`tsconfig.base.json` を見る(`scripts/` の全体は見ない) |

積み残し・注意(直していない):

- N-4: 進行中のジョブが 1 件もなくなると(一覧が空のときは取り下げないため)、答えていない `rule-pr` の依頼が残る。答えても `factory:merge` が `NOOP job-not-found` を返すだけで害はない。
- N-6: 依頼の本文で、引用の外に並べる値(hooks・effects の名前、語彙の一覧など)の件数に上限がなく、作った入力では 60,000 バイトを超えうる。そのときは窓口への追加が失敗して `failed(...)` の行になるが、失敗した候補は数えないので、後ろの PR は止まらない。
- (a) H-3 の検査に当たると、工場の 5 つの入口がすべて止まり、出るのは `ERROR checkout-not-clean` の 1 行だけで、確認の窓口には届かない(定期タスクの結果を見る必要がある)。
- (b) 開発者が手で取り下げたパケットは、PR が同じ状態(同じ先頭コミット・同じ検査の結果)なら、次の実行でまた出る(取り下げ済みは重複に数えないため)。
- (c) H-3 の検査は main のローカルのコミットを見るので、push していない main のコミットは、そのまま build・実行される。
- `pnpm verify` は終了コード 0。テストの末尾は `Test Files  198 passed (198)` / `Tests  1776 passed (1776)`。

