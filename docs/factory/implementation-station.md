# 実装の工程の定期タスク(手順書)

Claude アプリの定期タスクのセッションが読む。このセッションは、過去の会話を覚えていない。この文書だけで進める。**ほかのファイルは読まない。**

1. 次のコマンドを、そのまま 1 回だけ実行する。実行の道具のタイムアウトは `600000`(10 分)を指定する。`cd` はしない。引数を足したり変えたりしない。

   ```sh
   fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-implement-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
   ```

2. 出力が `NONE` の 1 行なら、`NONE` とだけ返して終わる。
3. それ以外なら、出力をそのまま返して終わる(`STUCK`・`ALERT`・`UNRESOLVED` の行も、そのまま返す)。出力の行の意味を調べたり、ほかのコマンドを実行したりしない。`factory:implement-resolve` は実行しない。

---

以下は、定期タスクのセッションは読まなくてよい(設計側と開発者のための説明)。

## このコマンドがすること

[PRD](../specs/2026-12-02-factory-implementation-station.md)(Claude の呼び方は [2027-01-01 の設計](../specs/2027-01-01-claude-only-factory.md)。それまでは `codex exec` を使う作りだったが、本番では動かしていない)。`factory:implement` の 1 回分である。`queued` のジョブを引き取り、tool を持たない Claude(`claude -p`)に `rule.ts` と `rule.test.ts` の中身を書かせ、sandbox の中で検収して、PR を開く(ジョブを `pr_open` にする)。PR を開いたあとは、`factory:packets` が承認の依頼を出す([rule-pr-chain.md](rule-pr-chain.md))。

1 つのジョブは、次の段階を順に進む。段階ごとに状態ファイルに保存する。1 回の実行は、残り時間(8 分半。`FACTORY_IMPLEMENT_BUDGET_MS` で短くだけできる)で終えられる段階だけを、続けて進める(PRD §5.3 の (a))。

| 段階 | すること | 出力の `stage:` |
|---|---|---|
| 引き取り | 開いているルールの PR が 5 件未満で、この工程が進めている途中のジョブがなければ、いちばん古い `queued` のジョブを取る。取る前に、`claude auth status` でログインを確かめる(切れていれば取らずに `ERROR claude-auth`)。`publish/` に main を clone し、既存の `prepareImplementation` と同じ遷移で scaffold を push して `implementing` にする(版は `cx02-v7`) | `claimed` |
| 準備 | `base/` に main を clone して install し、scaffold の `meta.json`・`SPEC.json` を置く。`base/` の中では何も実行しない | `prepared` |
| 実装 | `base/` から契約のファイルと既存のルールを読み、仕様と一緒に Claude に渡す(下の「Claude の呼び出し」)。返ってきた 2 ファイルを `draft/` に保存する。時間切れなら、次の実行がもう一度呼ぶ | `implemented`(時間切れは `implementing … claude:timeout`) |
| 検収 | `draft/` の 2 ファイルを、`base/` の新しい複製 `verify-<n>/` に写し、検収の sandbox の中で整形してから、既存と同じ項目を通す。通らなければ、違反を `last-violations.txt` に書いて実装に戻る(次の呼び出しに、前回の 2 ファイルと違反を渡す。1 つの試行につき 5 回まで)。途中で止まったら、次の実行は `draft/` から検収だけを続ける。検収の時間切れも、1 回目は違反にせずに次の実行でやり直し、同じ下書きで 2 回続けば違反にする | `verified`(落ちたら `rejected … round:<n>`) |
| 公開 | 秘密の検査のあと、新しい clone の `publish/` に 2 ファイルを写し、既存の publisher と同じ手順で commit・push・PR の作成(すでにある commit と PR があれば回収)を行い、`pr_open` にする。作業ディレクトリを消す | `pr_open pr:<番号>` |

出力は、次の形だけである。提案の名前・本文、SPEC の文字列、Claude が書いた文章、検収のコマンドの出力、管理 API の応答の本文は出さない。ルールは番号(`r0041`)だけで、slug は出さない。

```text
IMPLEMENT job:35 rule:r0041 stage:claimed attempt:1
IMPLEMENT job:35 rule:r0041 stage:prepared attempt:1
IMPLEMENT job:35 rule:r0041 stage:implemented attempt:1 round:1
IMPLEMENT job:35 rule:r0041 stage:verified attempt:1
IMPLEMENT job:35 rule:r0041 stage:pr_open pr:53
STUCK job:36 rule:r0042 event:verify-exhausted request:R-20261203-ab12cd
ALERT runs:3 errors:claude-auth,gh-pr-list request:R-20261203-cd34ef
ALERT job:38 rule:r0044 event:orphaned request:R-20261203-ef56ab
UNRESOLVED R-20261203-ab12cd
```

- ジョブの段階の失敗(通信、clone、`claude` のログインなど)は、`IMPLEMENT job:<番号> rule:<番号> stage:<段階> error:<種類>` の行を出し、終了コード 1 で終わる。状態はそのままで、次の実行がその段階からやり直す。
- `ALERT runs:<回数> errors:<種類,…> request:<依頼の番号>`: 実行の全体が失敗で終わった回数(種類を問わない。引き取りの前の確かめ、`gh` の一覧、管理 API、ジョブの段階の失敗を含む)が 3 回続いたので、確認の窓口に `human-task` の知らせを出した(`ref` は `implement-run:<日本時間の日付>:failing`、`--once`。1 日に 1 回まで)。本文は、続いた失敗の種類と意味、いまの状態、開発者か設計側がすること。数は状態ファイルに持ち、成功した実行と、何もすることがなかった実行(`NONE`)で 0 に戻る。出したあとも、次の実行はやり直しを続け、直ればそのまま進む。進めている途中のジョブがあるあいだは、新しいジョブを引き取らない。設定の誤り(`config-*`)やロックで止まった実行は、状態ファイルを読む前に終わるので数えない。
- `ALERT job:<番号> rule:<番号> event:orphaned request:<依頼の番号>`: この工程が引き取った(または工程の依頼への `retry` の答えで作り直された)のに、状態ファイルに引き継ぐ印がないジョブ。工程は進めず、`human-task` の知らせを 1 回だけ出す(`ref` は `implement:<ジョブ>@<試行>:orphaned`)。設計側のセッションが手の経路で扱う。
- 作業ディレクトリや検収を通った内容(`accepted/`)が消えていたら、止まったままにせず、準備からやり直す(`stage:restart`)。
- 全体の失敗は、標準エラーに `ERROR <種類>` の 1 行を出し、終了コード 1 で終わる。それまでに出す行(`STUCK` など)があれば、先に標準出力に出す。
- `UNRESOLVED <依頼の番号>`: 答えたのに、ジョブが同じ試行の `implementing` のままの `implement-stuck` の依頼。`retry` か `fail` と答えたのに `factory:implement-resolve` が実行されなかった・`ERROR` で終わったもの、または文章だけで答えたもの(この依頼からは `retry`・`fail` を実行できない。設計側のセッションが読んで扱う)。実行はしない。同じ依頼は 24 時間に 1 回だけ出す(印は `IMPLEMENT_WORK_ROOT` の下の `daifugo-factory-implement-notices.json`)。定期タスクのセッションは、この行をそのまま返すだけ。やり直すのは設計側のセッションで、開発者に確かめてから、`factory:implement-resolve` を同じ依頼の番号で実行する(審査の工程の `UNCONFIRMED` と同じ)。
- ほかの実行がロックを持っているとき(作業の根(`IMPLEMENT_WORK_ROOT`、なければ `~/Library/Caches/daifugo-together/factory-implement`)の `daifugo-factory-implement.lock`。`factory:implement-resolve` も同じ場所)は `NONE`。止まった実行の残り(pid がいない、20 分より古い)は取り除く。
- 置き場所の検査、管理 API の宛先の検査、`checkout-not-clean`、build の出力を出さないことは、ほかの `factory:*` の入口と同じ([rule-pr-chain.md](rule-pr-chain.md) の「許可」)。

### 止まったとき(`STUCK`)

次のとき、ジョブは `implementing` のまま、確認の窓口に依頼を 1 件出して、そのジョブを進めない。依頼の `ref` は `implement:<ジョブ>@<試行>:<出来事>` で、`--once` なので同じ出来事は 1 回だけ届く。止まったジョブがあっても、条件を満たせば次の `queued` のジョブは引き取る。

| 出来事 | いつ | 依頼の種類と選択肢 |
|---|---|---|
| `verify-exhausted` | 検収に 5 回落ちた(返答の形が違うものも 1 回に数える)。または Claude を 8 回呼んでも検収を通らなかった(時間切れと、呼び出しの失敗も数える。ログイン切れ・利用枠の上限・`claude` がない・tool の確かめの失敗は、ジョブのせいではないので数えない) | `implement-stuck`: `retry`(失敗による作り直しが残っていれば)、`fail` |
| `vocabulary-gap` | Claude が、返答の最後の行に `VOCABULARY_GAP` と書いた | `human-task`(選択肢なし)。語彙の拡張はしない |
| `secret-found` | 公開の前の秘密の検査に当たった(push していない) | `implement-stuck`: `retry`、`fail` |

この工程は、`implement:fail` と `implement:retry --kind failure` を、開発者の答えなしには実行しない。エンジンの語彙の拡張(`main` への push、`scripts/release.sh`)は、どの場合も実行しない。

開発者が答えたら、窓口のセッションが `factory:implement-resolve` を 1 回実行する([runbook-details.md](../review-inbox/runbook-details.md) §3 の 6)。

```sh
fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-implement-resolve-cli.js --request <id> --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
```

- `retry`: 既存の `implement:retry --kind failure` と同じ遷移(前のブランチを消し、試行の番号が 1 つ増える)。状態ファイルに「新しい試行を引き継ぐ」と書き、次の `factory:implement` が新しいブランチ `rule/<ruleId>-a<試行>` で続きを進める。出力は `RETRIED job:<番号> attempt:<番号>`。
- `fail`: 既存の `implement:fail` と同じ遷移(提案者に「実装できなかった」の通知が出る)。出力は `FAILED job:<番号>`。
- 次のときは、何も変えずに `NOOP <理由>`: 種類が違う(`not-an-implement-request`)、実装の工程が出した依頼でない(`not-from-implement-station`。`requested_by` が `factory-implement` でない)、ジョブの版が `cx02-v7` でない(`not-a-station-job`。開発者のセッションのジョブ)、`ref` がない(`no-reference`)、答えがない(`not-answered`)、文章だけ(`text-only-answer`)、ジョブがない・もう `implementing` でない(`job-not-found`・`job-not-implementing`。`fail` のあとにもう一度実行すると、サーバーが失敗にしたジョブを引けないので `job-not-found`)、依頼の試行がいまの試行でない(`stale-attempt`)、選択肢がいまは実行できない(`choice-not-executable`。作り直しを使い切ったなど)。
- `factory:implement` の実行中は、同じロックを取れずに `ERROR busy` で終わる(状態ファイルを書くため)。開発者がよいと言えば、少しあとでもう一度実行する。
- このコマンドは「常に許可」にしない(許可の確認に応じることが、本人が答えたことの確認になる)。

## 作業ディレクトリ(受け入れ条件 3〜5)

作業の根(`IMPLEMENT_WORK_ROOT`、なければ、再起動で消えない `~/Library/Caches/daifugo-together/factory-implement`。定期実行と resolve で同じ。手の経路 `implement:*` の既定 `$TMPDIR` は変えていない)の下に、ジョブと試行ごとに `daifugo-factory-implement-<ジョブ>-a<試行>/` を作る。状態ファイルは、その外の `daifugo-factory-implement-state.json`。

| 名前 | 作り方 | 誰が書くか | sandbox の外で、ここのプログラムを実行するか |
|---|---|---|---|
| `base/` | main の clone と install(`pnpm install --frozen-lockfile`、store からは hard link にせず複製で取り込む) | スクリプトだけ | install のときだけ(main のもの)。そのあとは複製の元にするだけ |
| `draft/` | Claude が返した 2 ファイル | スクリプトだけ | しない(読むだけ) |
| `verify-<n>/` | 検収のたびに `base/` から作る複製に、2 ファイルを写したもの | 検収のコマンド(検収の sandbox の中) | しない(検収のコマンドも sandbox の中) |
| `publish/` | main の新しい clone(install しない) | スクリプトだけ | する(`git`、`gh`) |
| `accepted/` | 検収を通った 2 ファイル | スクリプトだけ | しない(読むだけ) |

- Claude はディスクに触れない。返した文章をファイルにするのは、スクリプトだけである。
- 整形と検収のあとで `verify-<n>/` から 2 ファイルを読むとき: 根からの各階層がシンボリックリンクでない通常のディレクトリであることを確かめ、ファイルを `O_NOFOLLOW` と `O_NONBLOCK` で開き、開いた fd の `fstat` で、通常のファイル・link の数が 1・大きさ(64 KB・128 KB)以内を確かめてから読む。ルールのディレクトリに、決まった 4 つ以外の項目があれば違反にする。
- `draft/` と `verify-<n>/` の中のプログラム、`.git/hooks`、`.git/config`、`node_modules` は、どれも sandbox の外では実行しない。`git` は `publish/`(新しい clone)と主のチェックアウトでだけ実行する。
- 検収を通った内容は `accepted/` に写してハッシュを持ち、公開のときに `publish/` に写したもの(またはすでに push した commit の中身)が同じであることを確かめてから push する。

## Claude の呼び出し

審査と同じ `ClaudeCliCaller` で呼ぶ。引数、渡す環境変数(6 つだけ)、tool が 0 個であることの確かめは、[judge-station.md](judge-station.md) の「tool を持たない審査」と同じ。違うのは次の点である。

- 手順(`packages/pipeline/prompts/implement-factory.md`、cx02-v7)は `--system-prompt` で渡す。提案から作った内容(`meta.json`・`SPEC.json`・前回の 2 ファイル・違反)は、標準入力だけで渡す。
- 標準入力に入れるもの: ルールの書き方と契約の型(`claude-implement.ts` の `REFERENCE_FILES`)、仕様の hook と Effect がいちばん重なる既存のルール 3 件とそのテスト、`meta.json`、`SPEC.json`、2 回目からは前回の 2 ファイルと違反。`REFERENCE_FILES` のファイルを `main` で動かすと `reference-missing` で止まるので、一覧も直す(テストが実物で確かめる)。
- Claude は、2 ファイルの全文を、`=====BEGIN rule.ts=====` などの目印のあいだに書いて返す。足りない・重なる・空の返答は、検収の違反と同じに扱う。
- モデルは `CLAUDE_IMPLEMENT_MODEL`(既定 `opus`)。
- 返答の最後の行が `VOCABULARY_GAP` なら、語彙の拡張が要るとして止まる。文章は、依頼の本文に「データ」として引用するだけで、出力には出さない。

| エラーの種類 | 意味 | 回数に数えるか |
|---|---|---|
| `claude-auth` | ログインしていない。ターミナルで `claude auth login` | 数えない |
| `claude-limit` | 利用枠の上限に達した。枠が戻れば続きから進む | 数えない |
| `claude-missing` / `claude-spawn` | `claude` がない、起動できない | 数えない |
| `tools-present` / `tools-unknown` | tool が 0 個だと確かめられなかった。結果は使っていない | 数えない |
| `claude-unavailable` | 混雑、サーバーの失敗、通信の失敗 | 数えない |
| `claude-exit` / `claude-error` / `claude-output` | 異常終了、エラーの結果、出力の形が読めない | 数える |

## 検収の sandbox(受け入れ条件 5)

はじめに、同じ sandbox の中で `prettier --write` を 2 ファイルにかける(Claude はコマンドを実行できないため)。このとき書けるのは、ルールのディレクトリと `.sandbox-home/`・`.sandbox-tmp/` だけで、ルールのコードは実行しない。整形した内容を読み戻し、ここから先の検収の対象にする。

macOS の `sandbox-exec` の中で、`verify-<n>/` に対して、既存の検収(`implement:submit`)と同じ項目を実行する。`pnpm` は使わず、`verify-<n>/` の `node_modules` の入口を node で直接実行する(sandbox の中で `pnpm exec` が install を始めたため。PRD §8)。

1. `prettier --check`(2 ファイル)
2. `@daifugo/core` の build(`tsc -p tsconfig.build.json`)
3. `@daifugo/rules` の registry の生成(`scripts/generate-registry.mjs`)と typecheck(`tsc --noEmit`)
4. `rule.meta` と `meta.json` の一致(CI と同じ registry の検査。`vitest run packages/rules/src/registry-generator.test.ts -t meta.json`)。テストが 1 件以上実行されたことも確かめる(0 件なら違反)
5. 対象のテスト(`vitest run packages/rules/<id>/rule.test.ts`)

各 step のあとで、`verify-<n>/` の 2 ファイルを、検収の前に読んだ内容と照らす(上の読み方で)。違えば違反(`verify-tampered`)にする(検収の対象のコードが、検収の途中で自分やテストを書き換えることを防ぐ)。

あわせて、sandbox の外で、2 ファイルだけの差分(ルールのディレクトリに 4 つのファイルだけ)、`meta.json`・`SPEC.json` の不変、禁止の import と語、大きさ、`export const rule` を、既存の `inspectGeneratedRule` で `verify-<n>/` のコピーに対して確かめる(ファイルを読むだけ)。

sandbox の profile:

- 通信はすべて断る。書き込みは `verify-<n>/` の中の、検収が書く必要のある場所だけ: `.sandbox-home/`・`.sandbox-tmp/`・`packages/core/dist/`・`packages/rules/generated/` と、どの深さの `node_modules/.vite/`・`node_modules/.vite-temp/` も(vite の一時・cache)。`node_modules` の道具、設定のファイル、`packages/` の下のソースには書けない。そのうえで、検収の対象の 2 ファイルと、その親のディレクトリ(`verify-<n>/` まで)への書き込みを断る(書き換え、rename での差し替え、消すこと、親のディレクトリの付け替え)。
- 読み取りは、禁止の一覧の方式である。中身の読み取りを断るのは: ホーム(主の `.env.local`、`~/.ssh`、`~/.claude` を含む)、主のチェックアウト、確認の窓口、`$TMPDIR`、`/private/tmp`、`/Volumes`、`IMPLEMENT_WORK_ROOT`(`draft/`・`publish/`・状態ファイルを含む)。そのうえで、node の置き場所と `verify-<n>/` を許す。一覧にない場所(`/etc/passwd`、`/Users/Shared`、`/Library/Preferences`、`/opt/homebrew/etc` など)は読める。ディレクトリの属性(stat)は許す。パスは実パスで、末尾の `/` を落として書く。
- 実行できるのは node の実体だけ(`sh`・`open` などを起動できない)。mach のサービスの参照も断る。
- signal は、同じ sandbox の中のプロセス(自分と自分の子)にだけ送れる。
- 子プロセスの環境変数は `PATH=/usr/bin:/bin`、`verify-<n>/` の中を指す `HOME` と `TMPDIR`、`LANG`、`CI`、`NO_COLOR`、`FORCE_COLOR` だけ。
- 検収のコマンドの出力は、依頼の本文と、Claude に渡す違反にだけ、長さを切って載せる(依頼の本文には、秘密の形の文字列を含めば載せない)。定期実行の出力には出さない。

## 秘密の検査(受け入れ条件 6)

push の前に、2 ファイルの内容に次が含まれないことを確かめる。含まれていれば、push しないで `secret-found` で止まる。依頼には種類だけを書き、値は出さない。

- このプロセスの環境変数のうち、名前に `KEY`・`TOKEN`・`SECRET`・`PASSWORD`・`PASSWD`・`CREDENTIAL`・`PRIVATE`・`AUTH` を含むもの、または `PAT` を語として含むもの(`PATH` は含めない)の値。資格情報を含む URL の、ユーザー名とパスワードの部分。どれも 8 文字以上(短い値は誤検出を避けるために見ない)
- 秘密の形の文字列: 秘密鍵の見出し、GitHub の token(`ghp_` など、`github_pat_`)、OpenAI・Anthropic のキー(`sk-`)、Slack・AWS・Google・npm の token、JWT

## 状態ファイルと立て直し(受け入れ条件 7)

- 状態ファイルは、段階ごとに一時ファイルからの rename で書く。新しいジョブは、サーバーを変える前に「引き取り中」として書く。
- 依頼を出せなかったときは、作業ディレクトリと `last-violations.txt` を消さない。次の実行が、違反の内容を載せて依頼を出し直し、出せたら消す。
- 消えた・壊れたときは、サーバーの `implementing` のジョブのうち、版が `cx02-v7` のもの(この工程が引き取ったもの)を「引き取り済み」として拾い直し、作業ディレクトリを作り直す。同じ試行に止まった依頼(取り下げていないもの)があれば、止まったまま扱う。`retry` のあと(版もブランチもない)のジョブは、状態ファイルの印(`factory:implement-resolve` が書く、引き継ぐ試行の番号)があるときだけ拾う。状態ファイルが消えると、その印も消えるので拾わない(開発者の `implement:retry` と見分けられないため)。工程の依頼に `retry` と答えてあるのに印がないジョブと、版が `cx02-v7` なのにブランチがないジョブは、`ALERT … event:orphaned` の知らせを 1 回だけ出す。設計側のセッションが手の経路で扱う。
- 公開は、新しい clone で scaffold のブランチを取り直してから行う。すでに実装の commit が push してあれば、その中身が検収を通った内容と同じことを確かめて回収する(新しい commit を作らない)。開いている PR があれば、それを使う(PR を 2 つ開かない)。
- 開発者のセッションが進めている `implementing` のジョブ(版が `cx02-v5` など)には触れない。状態ファイルにあるジョブでも、試行やブランチが別の誰かに作り直されていれば、手を離す。

## 時間

- 1 回の実行は 8 分半まで。段階を始めるのに要る残り時間の目安: 引き取り 1 分半、準備 2 分半、実装 4 分(Claude の呼び出しのあとに検収の 2 分を残す。下書きがあって検収だけなら 1 分半)、検収 1 分半、公開 1 分半。
- `claude -p` の時間の上限は、残り時間から検収の 2 分を引いたもの(8 分まで、1 分より短くしない)。時間切れなら、次の実行が同じ内容でもう一度呼ぶ。
- clone は 3 分、install は 5 分、検収は 5 分まで(どれも残り時間で縮める)。
- sandbox の外の子プロセス(git・gh・pnpm・cp)は、1 回の実行の期限までの残り時間で止める。期限を過ぎていれば起動しない(再試行を含めて期限を越えないため)。入口には番人があり、9 分たっても終わらなければ(build のあとに始まるので、10 分より短くした)、`claude`・検収・git・gh・pnpm の子プロセスを孫ごと止めてロックを外し、`ERROR budget-exceeded` で終わる。
- 実行の道具が途中で止めた場合: SIGTERM・SIGINT・SIGHUP を受け取れば、`claude`・検収・git・gh・pnpm の子プロセスを孫ごと止めてロックを外す。状態は段階ごとに保存してあるので、次の実行が続きから進める。

## 許可

- 定期タスクの「常に許可」にするのは、上のコマンド 1 つだけである(設定ファイルには足さない。G-75)。`--inbox-dir` のほかの引数と、同じ引数の重ね書きを拒む。
- `factory:implement-resolve` は「常に許可」にしない。

## 準備(開発者)

- `.env.local` に、ほかの工程と同じ `ADMIN_PIPELINE_TOKEN`・`DAIFUGO_ADMIN_URL`・`RULE_REPOSITORY_URL`(`RULE_PR_ALLOWED_AUTHORS` は任意)。`IMPLEMENT_WORK_ROOT` は任意。
- `gh` がログインしていて、そのログインが許可の一覧にいること。`git` が origin へ push できること(`implement:*` と同じ)。
- `claude` のログイン([judge-station.md](judge-station.md) の「準備」と同じ)。API キーは使わない。
- **本物の `claude -p` での確かめ。** `pnpm --filter @daifugo/pipeline build` のあと、`node packages/pipeline/scripts/implement-rehearsal.mjs` を実行する。本番の管理 API にも GitHub にも触れずに、既存の 8切り と同じ内容の仕様 1 件を、引き取りから PR を開くところまで通す(手本として渡すファイルから、8切り の実装は外す)(`--fake` は Claude を呼ばず、検収の sandbox までを確かめる)。 `--rule <既存のルールの ID>` で、8切り 以外でも試せる。2027-01-01 に 4 件が通った(結果は [設計書](../specs/2027-01-01-claude-only-factory.md) §5)。prompt や渡す材料を変えたら、もう一度実行する。
- 定期タスクの登録は、設計側のセッションが行う。
