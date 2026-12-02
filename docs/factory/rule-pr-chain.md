# ルールの PR の承認と、承認後の連鎖の定期タスク(手順書)

Claude アプリの定期タスクのセッションが読む。このセッションは、過去の会話を覚えていない。この文書だけで進める。**ほかのファイルは読まない。**

1. 次の 2 つのコマンドを、この順に、そのまま 1 回ずつ実行する。どちらも、実行の道具のタイムアウトは `600000`(10 分)を指定する。`cd` はしない。引数を足したり変えたりしない。1 つ目が失敗しても、2 つ目は実行する。

   ```sh
   fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-advance-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
   ```

   ```sh
   fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-packets-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
   ```

2. 2 つの出力が、どちらも `NONE` の 1 行なら、`NONE` とだけ返して終わる。
3. それ以外なら、2 つの出力をそのまま返して終わる(`UNMERGED` の行も、そのまま返す)。出力の行の意味を調べたり、ほかのコマンドを実行したりしない。マージのコマンド(`factory:merge`)は実行しない。

---

以下は、定期タスクのセッションは読まなくてよい(設計側と開発者のための説明)。

## 全体の流れ

[PRD](../specs/2026-12-02-factory-rule-pr-approval-chain.md)。

1. 実装のセッションがルールの PR を開き、PR の検査(diff-guard・quality・rule-tests・simulation)が終わる。
2. `factory:packets` が、承認パケット(確認の窓口の `rule-pr` の依頼)を 1 件足す。
3. 確認の窓口のセッションが、依頼を開発者に見せる。開発者が `merge` と答えたら、窓口のセッションが `factory:merge` を 1 回実行して、PR をマージする([runbook-details.md](../review-inbox/runbook-details.md) §3 の 5)。GitHub で直接マージしてもよい。
4. `factory:advance` が、マージの記録 → release への出荷 → ルールの公開を、1 回の実行につき進められるところまで進める。提案者には、公開のときに既存の通知が届く。
5. 途中で止まったら、`factory:advance` が、確認の窓口に知らせ(`human-task`)を、同じ出来事につき 1 回だけ足す。

## `factory:advance`(連鎖)

次の 1 歩は、**GitHub とサーバーの状態だけ**から決める。確認の窓口の依頼や答えは読まない(窓口の道具は、知らせを書く `add --once` にしか使わない)。窓口のファイルを書き換えても、マージ・出荷・公開は起きない。

| ジョブの状態 | 見るもの | すること |
|---|---|---|
| PR を開いた | PR の状態(`gh pr view`) | マージ済みなら、マージを記録する(`implement:merged` と同じ `recordMergedImplementation`)。マージされずに閉じられていたら、知らせる(`pr-closed`) |
| マージ済み、マージのコミットがまだ release にない | origin/main の先頭、そのコミットの `packages/rules/rule-bundles.json`、そのコミットの main の CI | 先頭がマージのコミットを含み、版の記録(rule-version-bump.yml が書く)があり、そのコミットの CI(`ci.yml`、push か workflow_dispatch)が成功していれば、**そのコミットだけ**を release に出す(`implement:deploy` と同じ `deployMergedImplementation`。fast-forward でなければ push しない。CI を確かめたあとで main が動いていたら、push せずに次の実行に回す) |
| マージ済み、マージのコミットが release にある | 公開の検査、release の CI、デプロイ | 公開の検査を 1 回だけ行う(`implement:release` と同じ `releaseDeployedRule`、待たない)。本番が新しい版で動き、ルールが公開待ちで登録されていれば公開する。まだなら、release の CI とデプロイ(`deploy.yml`)の結果を見る |

- 待つ部分(`await-merge`、公開の待ち)は使わない。条件がそろうまでは何もせず、次の実行(定期タスクの間隔)で見直す。
- release へ出したかどうかは、「マージのコミットが release の祖先か」で決める。そのため、デプロイが失敗したジョブが残っていても、main の新しいコミットを毎回出し直すことはない。
- 2 つの実行が重ならないように、ロック(`$TMPDIR/daifugo-factory-advance.lock`)を取る。取れなければ `NONE`。
- `--skip-record` / `--skip-deploy` / `--skip-enable` で、段階ごとに止められる(ふだんの登録の行には付けない。止めたいときに、設計側が登録を差し替える)。
- **最初の登録(H-4)**: 登録の時点で、すでにマージ済みのジョブがあると、最初の実行で出荷と公開まで進む。最初は、上の 1 つ目の行の末尾に `--skip-deploy --skip-enable` を付けて登録し、記録だけが進むこと(出力が `NONE` か `merge:recorded` の行だけであること)を確かめてから外す。

### 止まったときの知らせ(受け入れ条件 9)

窓口に、種類 `human-task`、`ref` が `<出来事>:<対象>` の依頼を足す。道具の `--once` が、取り下げたものも含めて同じ `ref` の依頼があれば何も書かないので、同じ出来事は 1 回だけ届く。本文は決まった文と、番号・SHA・Actions の実行の URL だけで、ログや PR の題は載せない。

| 出来事 | いつ | 対象 |
|---|---|---|
| `pr-closed` | PR がマージされずに閉じられた | `<PR の番号>@<先頭コミット>` |
| `merge-record-failed` | マージの記録の検査に通らない(マージした先頭コミットがジョブと違う、など) | `<ジョブ>@<先頭コミット>` |
| `version-record-missing` | 版の記録のワークフローが失敗した | マージのコミット |
| `main-ci-failed` | 版の記録まで含んだ main の先頭の CI が失敗した(マージのコミットそのものの CI は、版の検査で必ず失敗するので見ない) | main の先頭 |
| `deploy-blocked` | マージのコミットが main にない、release を fast-forward できない | `<ジョブ>@<マージのコミット>` |
| `release-ci-failed` | release の CI が失敗した | release の先頭 |
| `deploy-failed` | release の CI は成功したが、`deploy.yml` が失敗した(2026-12-02 の Fly のトークンの期限切れ) | release の先頭 |
| `release-check-failed` | 本番のルールが公開待ちでない、公開の操作が断られた | `<ジョブ>@<マージのコミット>` |
| `release-not-live` | 成功したデプロイの実行の完了(`updatedAt`。やり直した実行は、やり直しの完了)から 20 分たっても、公開の検査が一致しない | `<ジョブ>@<マージのコミット>` |

- `deploy.yml` は `workflow_run` で起動するので、その実行の `headBranch` は `main` と出て、`headSha` は起動した時点の main の先頭になる(release の先頭とは限らない。2026-08-29 の実行で、release の CI は `a7ef765e…`、続くデプロイの実行は `ed35f554…` だった)。そのため、デプロイの実行は、release の先頭の CI の実行(`ci.yml`、`headBranch: release`、push)が終わったあと(完了の 15 秒前から)で最初に作られた `workflow_run` の実行で結ぶ(`gh run list --workflow deploy.yml` の最近 30 件から探す)。
- 通信の失敗(`gh` や `git` の失敗、管理 API の失敗)は知らせない。出力に `failed(<種類>)` の行が出て、次の実行がやり直す。

### 出力

```text
ADVANCED recorded=1 deployed=0 released=0 notified=1 failed=0
job:7	pr:12	merge:recorded
job:5	pr:10	notified(deploy-failed):R-20261202-ab12cd
```

行の値: `merge:recorded`、`deploy:pushed@<SHA の先頭 12 文字>`、`deploy:already@…`、`release:enabled`、`release:already`、`notified(<出来事>):<依頼の番号>`、`failed(<エラーの種類>)`。何も進めず、新しい知らせもなければ `NONE`。

## `factory:packets`(承認パケット)

1. サーバーから「PR を開いた」「マージ済み」のジョブを取る(`GET /admin/pipeline/jobs`、この PRD で足した読み取りの入口)。
2. 答えていない `rule-pr` の依頼を取り下げる。対象は、いまの PR の先頭コミットを指していないもの(修正が積まれた、マージされた)、PR がマージされずに閉じられたもの、検査の結果が依頼を出したときと変わったもの(`merge` を出した依頼で検査が失敗に変わった、出さなかった依頼で検査が通った。取り下げたあとで出し直す)。**ジョブの一覧が空で返ったときは、取り下げない**(宛先の誤りや一時的な障害で、依頼を消さないため)。
3. 「PR を開いた」ジョブで、PR の先頭コミットがジョブの記録と同じで、検査がすべて終わり、同じ `ref`(`pr:<番号>@<先頭コミット>`)の取り下げていない依頼がまだないものに、依頼を 1 件足す。1 回の実行で 1 件まで(`--limit`、2 桁まで)。失敗した候補は数に入れず、後ろの PR に進む。
   - 区分: **既定では実行しない**(この Mac で PR のコードを実行しないため。依頼には「区分は載せていない」と書き、PR の検査の成否だけを載せる)。入れるときは、引数ではなく `.env.local` に `FACTORY_CLASSIFY=1` を書く(検査がすべて通った PR で、PR の先頭コミットを一時ディレクトリに clone し、秘密を持たない環境変数で `pnpm install` と `rules:classify` を実行する。5 分まで)。`--classify` は知らない引数として拒む。
   - AI のレビュー: 審査の工程と同じ、道具を持たない `claude -p` に、提案の原文、SPEC、表示のメッセージ、PR の差分、教訓の台帳の recorded の教訓を渡す(3 分まで)。失敗しても依頼は出す。
   - main にあって release にないコミット(この依頼を作った時点): `git log origin/release..origin/main`(コミットの題は引用)。出荷のときは、その時点の main の先端が出ることを、依頼に書く。
   - 依頼を作った日時(日本時間)を書く。
   - 本文は 60,000 バイトまで。超えるときは、引用・指摘・コミットの一覧を段階的に短くし、切ったことを書く。それでも窓口に足せなければ、AI のレビューを「載せられなかった」にして 1 回だけ出し直す。
4. 材料を集めたあとで PR が変わっていたら、出さずに次の実行に回す。

出力:

```text
PACKETS requested=1 withdrawn=1 failed=0
job:-	pr:12	withdrew:R-20261202-0a1b2c
job:7	pr:12	request:R-20261202-ab12cd
```

検査に失敗がある PR は、`request:<番号>(checks-failed)` と出て、依頼に `merge` の選択肢がない。検査が終わっていない PR は、何も出さない(`NONE`)。`gh pr checks` が何も出さずに失敗したとき(認証・通信の失敗、検査がまだ 1 つも登録されていない PR)は、`failed(gh-pr-checks)` の行が出る。

- `UNMERGED <依頼の番号>`: `merge` と答えたのに、PR が同じ先頭コミットで開いたままの依頼(`factory:merge` が実行されなかった、`ERROR` や `NOOP` で終わった)。マージはしない。同じ依頼は 24 時間に 1 回だけ出す(印は `$TMPDIR/daifugo-factory-packets-notices.json`。消えても壊れても、1 回出し直すだけ)。定期タスクのセッションは、この行をそのまま返すだけ。マージをやり直すのは設計側のセッションで、開発者に確かめてから、`factory:merge` を同じ依頼の番号で実行する(審査の工程の `UNCONFIRMED` と同じ。G-85)。

## `factory:merge`(窓口のセッションが実行する)

```sh
fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-merge-cli.js --request <id> --pr <PR の番号> --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
```

`--pr` は必須で、依頼の見出しの PR の番号を書く(許可の確認の画面に、マージする PR の番号が出るように)。依頼の `ref` の PR の番号と違えば `NOOP pr-mismatch`。

依頼から読むのは、種類・状態・選んだ選択肢・`ref` だけである。マージの対象は、`ref` の PR の番号で引いたサーバーのジョブと、GitHub の PR から決める。次のどれかに当たれば、何もせずに `NOOP <理由>` を返す。

| 理由 | 当たるとき |
|---|---|
| `not-a-rule-pr-request` / `no-reference` | 種類が `rule-pr` でない、`ref` がない |
| `not-answered` / `text-only-answer` / `not-merge` | 答えがない、文章だけ、`merge` でない |
| `job-not-found` / `job-not-open` / `already-merged` | その PR のジョブが進行中にない、「PR を開いた」でない、もうマージ済み |
| `head-changed` | ジョブか PR の先頭コミットが、依頼の `ref` と違う |
| `pr-not-open` / `pr-is-draft` | PR が閉じている、下書き |
| `not-a-rule-branch` / `base-not-main` / `cross-repository` | ブランチが `rule/` でない、ジョブのブランチと違う、base が main でない、fork から |
| `author-not-allowed` | PR の作成者が、リポジトリの持ち主と `RULE_PR_ALLOWED_AUTHORS` にいない |
| `checks-failed` / `checks-pending` | 検査に失敗・取り消しがある、まだ終わっていない(必須の 4 つは、それぞれ 1 回ずつ成功が要る) |

すべて通れば、`gh pr merge <番号> --merge --match-head-commit <先頭コミット>` を 1 回だけ実行する(確かめたあとで PR が変わっていたら、GitHub の側で失敗する)。出力は `MERGED pr:<番号> job:<番号>`。`gh` のログインが許可の一覧にいなければ `ERROR gh-login`。

## 許可

- 定期タスクの「常に許可」にするのは、上の 2 つのコマンドだけである(設定ファイルには足さない。G-75)。どちらも、知らない引数と、同じ引数の重ね書きを拒む。管理 API の宛先は `.env.local` の `DAIFUGO_ADMIN_URL`(なければ `ADMIN_PIPELINE_URL`)だけで、どちらもなければ、手元の既定値に向けずに `ERROR config-admin-url` で止まる。
- 工場の 7 つの入口(`factory-judge`・`factory-confirm`・`factory-packets`・`factory-merge`・`factory-advance`・`factory-implement`・`factory-implement-resolve`)は、リポジトリの現在のブランチが `main` でない、または `packages/` の下と `scripts/review-inbox.mjs`・`pnpm-lock.yaml`・`tsconfig.base.json` にコミットしていない変更(追跡しているファイルの変更と、追跡していないファイル)があるとき、build も実行もせずに `ERROR checkout-not-clean` で止まる(作業中のコードを定期タスクが動かさないため。ほかの変更は見ない。見るのはローカルのコミットなので、push していない main のコミットはそのまま動く)。
- `factory:advance` は release へ push し、ルールを公開する。それでも「常に許可」にしてよいのは、進めるかどうかを、開発者がマージしたという GitHub の事実と、CI・デプロイ・サーバーの検査だけで決めるからである(窓口の答えは読まない)。
- `factory:merge` は「常に許可」にしない。許可の確認に応じることが、本人が答えたことの確認になる。

## 準備(開発者)

- リポジトリの根の `.env.local` に、`ADMIN_PIPELINE_TOKEN`・`DAIFUGO_ADMIN_URL`(審査の工程と同じ)と、`RULE_REPOSITORY_URL`(`implement:*` と同じ値。`git@github.com:<持ち主>/<リポジトリ>.git` の形も `https://github.com/<持ち主>/<リポジトリ>` の形もよい。リンクと、区分の判定の clone には https の形を使う。リポジトリは公開なので、clone に認証は使わない)。`RULE_PR_ALLOWED_AUTHORS` は任意(diff-guard と同じ値)。
- `gh` がログインしていて、そのログインが許可の一覧にいること(`implement:*` と同じ)。`git` が origin へ push できること。
- 本番のサーバーが、ジョブの一覧の入口(`GET /admin/pipeline/jobs`)を持つ版であること。古い版(知らない `/admin/` の道を、404 か画面の HTML で返す)では、2 つのコマンドと `factory:merge` が `ERROR server-without-job-list` で止まる。
- `claude -p` の準備は、[judge-station.md](judge-station.md) の「準備」と同じ。
- 定期タスクの登録は、設計側のセッションが行う。
