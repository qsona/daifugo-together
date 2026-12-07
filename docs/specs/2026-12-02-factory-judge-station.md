# 工場: 審査の工程を無人で回す(2 つの AI の審査の実行と、開発者への確認)

- 日付: 2026-12-02 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-02。再レビューを 1 回経た。実際の `claude -p` での確認は 2026-12-02 に済んだ(§8 の「ログイン後の確認」)。定期タスクの登録は、本番への出荷のあとで設計側のセッションが行う)
- 関連: [decision-log.md](../decision-log.md) G-35〜G-44・G-63・G-65・G-75・G-77・G-78、[software-factory-elements.md](../software-factory-elements.md) 要素 2、[2026-12-01-factory-dual-judgment.md](2026-12-01-factory-dual-judgment.md)、[2026-12-01-factory-review-inbox.md](2026-12-01-factory-review-inbox.md)
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ
- その後: 2026-12-07 に、開発者の決定で `factory:judge` は Claude だけで審査するよう変わった(Codex を呼ばない、`--skip-codex`・`--skip-claude` はなくした。G-121)。この PRD の Codex の記述は、当時の設計として残す。いまの動きは [factory/judge-station.md](../factory/judge-station.md)

## 1. 背景と目的 [変更不可]

提案は、Codex と Claude の両方が審査し、サーバーが 2 つの判定を照合する(G-35〜G-41)。記録と照合の仕組みは main にあるが、次の 3 つがない。

1. Claude の側の審査を実行するもの(あるのは、JSON を手で送る `dual record` だけ)。
2. Codex の側の審査を、開発者が手で起動しなくても実行するもの(いまは開発者が `judge` を実行している)。
3. 照合の結果を開発者に届け、開発者の答えで確定するもの(いまは開発者が `review` を実行している)。

この PRD は、この 3 つを作り、審査の工程を「開発者が自分から何も実行しなくても進む」状態にする。開発者がするのは、承認の窓口(確認の窓口)に届いた依頼に答えることだけである。

Claude の側の審査は、`claude -p`(画面なしでモデルを呼ぶ使い方)を、道具をすべて外して呼ぶ方法で行う。開発者が 2026-12-01 に決めた(確認の窓口 `R-20261201-c5e19d`、G-78)。

## 2. ユーザー体験 [変更不可]

1. Claude アプリの定期タスクが、決まった間隔で、コマンドを 1 つ実行する。
2. 審査を待つ提案も、開発者に届ける照合もなければ、`NONE` の 1 行を返して終わる。
3. 審査を待つ提案があれば、Codex と Claude の両方の審査を実行して、サーバーに記録する。
4. 2 つの判定が揃い、開発者の確定が要る提案は、確認の窓口に依頼として入る。依頼には、提案の本文、2 つの判定と理由、提案者に届く文面、選択肢ごとに起きることが、すべて載っている。
5. 開発者が窓口で答えると、窓口のセッションが、決まったコマンドを 1 つ実行して確定する。開発者は、そのコマンドの許可の確認に応じるだけでよい。
6. 同じ提案の依頼を、二度出さない。

## 3. 受け入れ条件 [変更不可]

1. **道具を持たない審査。** Claude の側の審査を行うモデルは、道具(コマンドの実行、ファイルの読み書き、Web、MCP など)を 1 つも持たない。実行のたびに、道具が 0 個であることを機械で確かめ、確かめられなければ、その提案の審査を中止する(記録しない)。
2. **提案の本文が、道具を持つセッションに流れない。** 定期タスクのセッションが実行するコマンドは、標準出力と標準エラーに、提案の本文、提案の名前、モデルが書いた文章(理由、SPEC など)を出さない。出してよいのは、番号、件数、決まった語の判定値、エラーの種類だけである。
3. **秘密が、審査のモデルに渡らない。** `claude -p` の子プロセスに、パイプラインのトークンなどの秘密を、環境変数でも引数でも渡さない。作業ディレクトリは、空の一時ディレクトリにする(リポジトリの `CLAUDE.md`、skill、設定を読ませない)。
4. **両方の審査が実行される。** 審査を待つ提案に対して、Codex の側(既存の `judge` と同じ処理)と、Claude の側が実行され、既存の API で記録される。Claude の側は、Codex の側と同じプロンプトと同じ出力の形を使う。
5. **確定はしない。** このコマンドは、提案の状態を変えない(確定、却下、カードの発行をしない)。サーバーの自動確定(`dual_judgement_auto_confirm`)の設定にも触れない。
6. **開発者への依頼。** 2 つの判定が揃って照合が済み、提案がまだ審査待ちのものについて、確認の窓口に依頼を 1 件ずつ足す。同じ照合に対する依頼は、二度足さない。依頼は、[review-inbox/README.md](../review-inbox/README.md) の「依頼の本文の書き方」に従い、外から来た文章(提案の本文、モデルが書いた理由)は、引用にして「データ」と示す。
7. **提案者に届く文面を、依頼に載せる。** 選択肢ごとに、提案者に届く通知の文面(却下の理由など)と、カードが出るかどうかを、そのまま載せる。
8. **答えの実行。** 開発者の答えを受けて確定するコマンドがある。依頼の番号を 1 つ受け取り、答えを読み、サーバーの確定の操作を 1 回だけ行う。次のときは、何もせずに理由を返す: 答えがない、依頼がこの種類でない、依頼を出したあとで審査がやり直されている(依頼が指す照合が、もう最新でない)、提案がもう審査待ちでない。同じ依頼に二度実行しても、二度確定しない。
9. **未処理がなければ、すぐ終わる。** 審査を待つ提案も、依頼にしていない照合もないとき、コマンドは `NONE` の 1 行だけを出して、終了コード 0 で終わる。モデルを呼ばない。
10. **1 回の実行の上限。** 1 回の実行で扱う提案の数に上限がある。1 件の失敗で、ほかの提案の処理を止めない。失敗は、番号とエラーの種類だけを出す。
11. `pnpm verify` が通る。既存の `judge`・`review`・`confirm`・`dual` の動きを変えない。

## 4. スコープ外 [変更不可]

- 定期タスクの登録(設計側のセッションが行う)。
- 自動確定を「入」にすること。本番の設定の変更。
- 本番への読み書き。実装とテストは、手元のサーバーか、テスト用のサーバーだけで行う。
- Codex の審査を、実装担当が実際に実行すること(開発者の ChatGPT の利用枠を使うため)。Codex の側は、既存の処理を呼ぶ形にして、テストでは差し替える。
- ルールの実装、PR、マージ後の連鎖(別の PRD)。
- エンジン拡張が要る提案の、拡張の作業の開始(開発者が「進める」と答えたあとの作業は、設計側のセッションが行う。G-63)。

## 5. 詳細仕様 [変更可・記録必須]

細部は確定ではない。よりよい案があれば変えて、実装記録に残す。

### 5.1 置き場所とコマンド

- `packages/pipeline` に足す(プロンプトと出力の形を、既存の審査と共有するため)。`scripts/run-cli.mjs` を通し、`.env.local` を読む既存の形に合わせる。
- コマンドは 2 つ。名前は仮である。
  - `pnpm --filter @daifugo/pipeline factory:judge`: 定期タスクが実行する(§5.2〜§5.5)。
  - `pnpm --filter @daifugo/pipeline factory:confirm -- --request <依頼の番号>`: 窓口のセッションが、開発者の答えのあとに実行する(§5.6)。
- 確認の窓口の置き場所は、`REVIEW_INBOX_DIR` か `--inbox-dir` で受け取る。既定値は持たせない。窓口の読み書きは、`scripts/review-inbox.mjs` を子プロセスで呼ぶか、同じ処理を共有する(ファイルを直接書かない)。
- トークンは、既存と同じ `ADMIN_PIPELINE_TOKEN` を使う(照合の一覧と確定が、全権限のトークンだけを受け付けるため)。権限を絞ったトークンでの実行は、クラウドに移すときに扱う。

### 5.2 `factory:judge` の流れ

1. 審査を待つ提案を取る(Codex の側: `GET /admin/pipeline/screening`。Claude の側: `GET /admin/pipeline/side-judgements/pending?side=claude`)。
2. Codex の側の審査を、既存の `judge` と同じ処理で実行する(§5.3)。
3. Claude の側の審査を実行する(§5.4)。
4. 照合の一覧を取り、依頼にしていないものを窓口に足す(§5.5)。
5. 何も処理しなかったら `NONE`。処理したら、件数と番号だけの要約を出す。例:

   ```text
   JUDGED codex=2 claude=3 failed=1
   REQUESTED 2
   01M8RNMWMYHSGW1YRQWAD82GG3	codex:recorded	claude:recorded	request:R-20261202-ab12cd
   01M8RNMWNJSR15TZ0V9XXW7B4Y	codex:skipped	claude:failed(tools-present)	request:-
   ```

- 1 回の実行で扱う提案は、既定で 3 件まで(`--limit`)。古い順に取る。
- `--skip-codex` と `--skip-claude` を持たせる(片方だけ止められるように)。
- 2 つの実行が重ならないように、ロックを取る。取れなければ `NONE` を返す。

### 5.3 Codex の側

- 既存の `judge-run.ts` の処理を、関数として呼ぶ(子プロセスで `judge` を呼んでもよい)。モデル、タイムアウト、再試行は、既存の既定値のまま。
- 既存の `judge` は、標準出力に提案の名前や理由を出している可能性がある。`factory:judge` からは、出力を捨てるか、受け入れ条件 2 を満たす形に絞る。
- `codex` のバイナリがない、ログインしていない、などで失敗したら、その旨をエラーの種類で出し、Claude の側は続ける。

### 5.4 Claude の側

- 提案 1 件につき、E6(注入の判定)と CX-01(ルールの判定)の 2 回、`claude -p` を呼ぶ。プロンプトは、既存の `buildInjectionJudgePrompt` と `buildCxJudgePrompt` をそのまま使い、出力の形は、既存のスキーマ(E6 の L3 のスキーマ、`CX01_OUTPUT_SCHEMA`)を使う。E6 の最終の判定が通過でなければ、CX-01 は呼ばない(サーバーの決まりに合わせる)。
- 呼び方の案(オプションの名前と挙動は、`claude --help` と実際の実行で確かめて、実装記録に書く)。
  - プロンプトは標準入力で渡す。引数に入れない。
  - 道具を外す: `--tools ""` と `--disallowedTools "mcp__*"`。MCP の設定を読ませない(`--strict-mcp-config` など)。ユーザーやプロジェクトの設定、hook、skill を読ませない(`--setting-sources` など)。
  - 出力は JSON にし、スキーマを渡せるなら渡す(`--output-format`、`--json-schema`)。渡せなければ、出力を既存の parser(`parseAiJudgement` など)で検査する。
  - 1 往復で終える(`--max-turns 1` など)。タイムアウトを付ける。
  - 作業ディレクトリは、実行のたびに作る空の一時ディレクトリ。子プロセスの環境変数は、動かすのに要るもの(`PATH`、`HOME` など)だけを渡す。
- **道具が 0 個であることの確認。** 実行の最初に出る情報(`--output-format stream-json --verbose` の `init` など)から、道具と MCP サーバーの一覧を読み、どちらも空でなければ、その呼び出しを捨てる(エラーの種類 `tools-present`)。読めなければ、同じく捨てる(`tools-unknown`)。
- モデルは、既定で Opus(`CLAUDE_JUDGE_MODEL` で変えられる)。`claude` のバイナリは `CLAUDE_BIN` で差し替えられる(テストで使う)。
- 記録は、既存の `POST /admin/proposals/:id/side-judgement`。`runId` は実行ごとに作る。`promptVersion` は、Codex の側と同じ値。`already_recorded` は成功として扱う。
- 定期タスクのセッションの中から `claude -p` を呼ぶことになる。入れ子で動くこと(環境変数の干渉がないこと)を、実際に確かめる。

### 5.5 窓口への依頼

- 対象は、照合が済んでいて、提案がまだ審査待ちで、その照合に対する依頼がまだない(取り下げたものを除く)もの。
- 依頼と照合を結ぶ印を、窓口の依頼に持たせる。`review-inbox.mjs add` に、決まった形の 1 語を受ける項目(たとえば `--ref reconciliation:<番号>`)を足し、同じ `ref` の依頼が残っていれば `add` が拒む。`list --json` と `show --json` に出す。
- 依頼の種類: 照合が「ずれ」なら `judgement-mismatch`、「両方がエンジン拡張が要る」なら `extension-review`、一致(自動確定が「切」のあいだ)なら `judgement-confirm`(種類を足す)。
- 本文に載せるもの。
  - 見出し(提案の名前は、見出しに入れない。番号と照合の結果だけにする。見出しは通知に出るため)。
  - 提案の本文と名前(引用。データ)。
  - Codex の判定と Claude の判定を並べる。判定値、却下の区分、利用者向けの理由、内部向けの理由、確信度、SPEC の要約。モデルが書いた文章は引用にする。
  - 2 つの判定がどこでずれたか(通すか却下か、却下の区分、カード、エンジン拡張)。
  - 選択肢ごとに起きること。提案者に届く文面と、カードが出るかどうかを含む。
  - 推奨は書かない(2 つの AI の判定そのものが材料で、どちらかに寄せると判定の独立が崩れるため)。かわりに、一致か、どこがずれたかを 1 行で書く。
- 選択肢の案。実行できないものは、選択肢に出さない。
  - `as-codex`: Codex の判定のとおりに確定する(通すなら SPEC の承認、却下なら却下の確定、注入ならカードつきの却下)。
  - `as-claude`: Claude の判定のとおりに確定する。既存の確定の API で実行できる組み合わせだけ出す(たとえば、Claude が却下で、その区分と理由で確定できる場合)。実装に使う SPEC は Codex のもの、という決まり(要素 2)があるので、「Claude は通す、Codex は却下」のときに Claude の SPEC で進める選択肢は出さない。
  - `hold`: まだ決めない(24 時間後に、もう一度届く)。
  - `extension-review` のときは、`proceed`(ルールの仕様を見て、拡張を進める)、`reject`(Codex の判定の区分で却下できるなら)、`hold`。
  - 文章で答えた場合は、記録だけする(設計側のセッションが読んで扱う)。

### 5.6 `factory:confirm`

- 依頼を読み(`show --json`)、`ref` から照合を引く。受け入れ条件 8 の検査をしてから、答えに対応する確定の操作を 1 回行う(既存の `confirmation.ts` の処理を使う)。
- `hold`、`proceed`、文章だけの答えは、何もしない(`NOOP <理由>` を返す)。
- 実行した結果を、1 行で返す(番号と、行った操作の種類だけ)。二度目の実行は、提案がもう審査待ちでないので `NOOP` になる。
- actor は、開発者の確定であることがわかる値にする(`factory:` で始まる値は、サーバーが予約しているので使わない)。
- [review-inbox/runbook-details.md](../review-inbox/runbook-details.md) に、「`judgement-confirm`・`judgement-mismatch`・`extension-review` の依頼に答えを記録したら、このコマンドを 1 回実行する」を足す。使ってよい操作の表にも足す。このコマンドは、定期タスクの「常に許可」にしない(G-75。許可の確認に応じることが、本人が答えたことの確認になる)。

### 5.7 定期タスクの手順書

- `docs/factory/judge-station.md` に置く。中身は、コマンドを 1 つ実行し、`NONE` なら `NONE` とだけ返して終わる、それ以外なら出力の要約をそのまま返して終わる、だけにする。ほかのファイルを読ませない。
- 「常に許可」にするコマンドは、この 1 つだけである。コマンドの形は、引数まで固定する(前方一致で、ほかの操作に使えないように)。
- 実行に数分かかることがある。定期タスクのセッションが使う実行の道具のタイムアウト(既定 2 分)に収まらない場合の扱いを決める(上限の件数を下げる、提案 1 件ごとに区切って進められるようにする、など)。

## 6. 技術設計メモ [参考]

- 既存の審査: `packages/pipeline/src/judge-run.ts`、`app-server-judge.ts`、`judge-prompt.ts`、`packages/server/src/injection/app-server-judge.ts`、`judge-prompt.ts`。
- 2 ベンダーの記録と照合: `packages/server/src/pipeline/dual-judgement.ts`、`packages/pipeline/src/dual-cli.ts`。
- 確定: `packages/pipeline/src/confirm.ts`、`confirmation.ts`、`review-cli.ts`。
- 確認の窓口: `scripts/review-inbox.mjs`、`docs/review-inbox/`。
- 手元のサーバーでの試し方: `docs/runbooks/e6-local-screening.md`。
- `claude -p` は、開発者のログイン(サブスクリプション)で動く。実装担当が手元で数回呼んで確かめてよい(本物の提案ではなく、テスト用の文章で)。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- `claude -p` のオプションの正確な名前と、道具が 0 個であることを確かめる方法。
- スキーマつきの出力が `claude -p` でできるか。できない場合の検査のしかた。
- 「Claude の判定のとおりに確定する」を、既存の API でどこまで実行できるか。
- 照合の一覧の API が、依頼の本文に要る項目(2 つの判定の中身)をすべて返すか。返さなければ、読み取りの項目を足す(足すなら、追加だけにする)。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: 452b16a(`452b16a docs: add the PRD for the unattended judge station and record the judge method decisions`)

### 作ったもの

- **コマンド 2 つ**(`packages/pipeline`、`run-cli.mjs` を通し `.env.local` を読む既存の形)
  - 定期タスクに登録する 1 行(手順書: [factory/judge-station.md](../factory/judge-station.md)):
    `fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-judge-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/`
  - 窓口のセッションが使う 1 行([runbook-details.md](../review-inbox/runbook-details.md) §0・§3 の 4):
    `fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-confirm-cli.js --request <id> --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/`
  - `pnpm --filter @daifugo/pipeline factory:judge` / `factory:confirm` も package.json にあるが、pnpm が実行の見出しの行を出すので、定期タスクには上の形を使う。
- `claude-judge.ts`: Claude の側の審査。`claude -p` を道具なしで呼び、init の `tools` と `mcp_servers` が空の配列であることを毎回確かめる(§5.4。引数は手順書に記載)。プロンプトは Codex の側と同じ `buildInjectionJudgePrompt` / `buildCxJudgePrompt` を標準入力で渡し、出力は同じ検査(`parseL3Judgment` / `parseCxJudgeOutput`)に通す。E6 の最終判定は、サーバーと同じ `evaluateLocalL3` で決め、通過のときだけ CX-01 を呼ぶ。
- `factory-judge.ts`: 1 回分の流れ(§5.2)。Codex の側は既存の `judge`(`dist/judge.js --proposal-id <id> --limit 1`)を子プロセスで呼び、その出力(標準出力・標準エラーの JSON 行)は結果の語を決めるためにだけ読んで捨てる。ロック、時間の上限、提案ごとの失敗の分離を持つ。
- `factory-request.ts`: 照合から、依頼の種類・実行できる選択肢・本文を作る(§5.5)。`factory:confirm` も同じ関数で、いまの照合から選択肢を計算し直す。
- `factory-confirm.ts`: 答えを確定の操作 1 回に移す(§5.6)。
- `factory-io.ts` / `factory-errors.ts`: 管理 API と窓口(子プロセスで `review-inbox.mjs`)の呼び出し。エラーは決まった形の「種類」だけにし、API の応答の本文や子プロセスの出力を入れない。
- **サーバー(読み取りの項目の追加だけ。DB は変えていない)**
  - `ReconciliationDetail.current`: 照合した Codex の検査・判定と Claude の判定が、どれもいま効いていて、提案が審査待ちなら true(版の繰り上げで Codex だけ再判定した場合や、再審査に戻した場合は false)。
  - `E6Detail.rejectionWording`: その E6 の遮断を確定したときに、マイ提案に出る見送りの理由(`confirmE6Rejection` と同じ選び方)。
  - `GET /admin/pipeline/reconciliations?id=N`: 照合 1 件を引く(なければ空の一覧、形の違う id は 400)。
  - `injection/rejection-wording.ts` を index から export し、`L3_OUTPUT_SCHEMA`・`parseL3Judgment`(旧名 `parseJudgment`、ファイル内だけで使っていた)・`signalLabels` を export した。挙動は変えていない。
- **確認の窓口**: `review-inbox.mjs` に `ref`(`--ref reconciliation:<番号>`、決まった形の 1 語だけ、2 回渡せない、取り下げていない同じ `ref` があれば答え済みでも `add` が拒む、`list --json` と `show --json`・`show` の表示に出る)と、種類 `judgement-confirm` を足した。README の項目表と runbook-details の手順・許可の表を更新した。

### 置いた仮定

裁定してほしい順に並べる。

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| Claude の側では `--json-schema` を使わず、出力の JSON Schema をシステムプロンプトに書いて、出力を既存の検査に通す | 手元の確認で、`--json-schema` を付けると init の `tools` が `["StructuredOutput"]` になった。受け入れ条件 1(道具が 0 個であることを機械で確かめる)をそのまま満たすため | スキーマを強制しないぶん、形の崩れた出力が増えうる(`invalid-output` で記録しない)。`StructuredOutput` だけを許す形に変えるなら、受け入れ条件 1 の書き換えが要る(下の提案 1) |
| システムプロンプトは、Codex の側の `baseInstructions` と同じ英文に、出力の JSON Schema を足したもの(`--system-prompt` で Claude Code の既定のシステムプロンプトを置き換える) | 「同じプロンプト」を、標準入力に渡す本文(提案を含む部分)が同一であること、と読んだ。既定のシステムプロンプトには、作業ディレクトリなどの環境の情報が入る | 既定のシステムプロンプトのほうが判定の質がよい、などなら `--append-system-prompt` に変える |
| モデルが出力全体を 1 つのコードブロック(```json)で囲んだときだけ、それを外して検査する。ほかの前置きや後書きは受け付けない | スキーマを強制していないため、よくある包み方だけを許した | 厳しすぎるなら `invalid-output` が増える |
| 子プロセスの環境変数は `PATH`・`HOME`・`USER`・`LOGNAME`・`TMPDIR`・`LANG` だけ | 受け入れ条件 3。アプリの中のセッションの `CLAUDE_*`・`ANTHROPIC_*` は、入れ子の干渉と秘密の受け渡しのもとになる | 認証にほかの変数が要ると分かったら、許す一覧に足す(秘密でないものに限る) |
| 記録する `model` は、init が申告したモデル名(なければ `CLAUDE_JUDGE_MODEL`、既定 `opus`) | 別名(`opus`)より、実際のモデル名を残すほうが影運転の評価に使える | — |
| Codex の側は、既存の `judge` を提案 1 件ずつ子プロセスで呼ぶ(関数に切り出さない) | 既存の `judge` は、提案の名前や理由を標準出力に出し、`codex app-server` の標準エラーを親の標準エラーに流す。同じプロセスで呼ぶと受け入れ条件 2 を守れない。子プロセスなら `judge` を変えずに済む | 1 件ごとに一覧の API を呼び直すので、件数が増えると遅い。そのときは `judge-run.ts` を関数に切り出す |
| Codex の側の失敗の種類は、`judge` の出力の `error` の文から分類する(`ENOENT` → `codex-missing`、`timed out` → `codex-timeout` など) | `judge` の出力の形を変えないため | `judge` のエラーの文が変わると、`codex-failed` にまとまる(誤った記録はしない) |
| 依頼の対象は、照合の一覧の新しいほう 200 件のうち `current` が true のもの | 提案が審査待ちで、照合がいまのものなら、確定も依頼もまだ。量は 1 日に数件の想定 | 照合が 200 件を超えて積もると、古い照合を見落とす |
| 1 回の実行は、提案 3 件まで・8 分まで(過ぎたら新しい審査を始めない)。Codex の側は 1 件 5 分、Claude の側は 1 回 3 分で止める。手順書で、実行の道具のタイムアウトに 600000 を指定させる | §5.7。既存の `judge` は 1 回 60 秒 × 最大 3 回 × 2 段階で、1 件に数分かかりうる | 定期タスクの実行の道具が 10 分を許さないなら、`--limit 1` を手順書のコマンドに足す |
| `factory:confirm` の actor は `developer:review-inbox:<依頼の番号>` | 開発者の確定であることと、どの依頼から来たかがわかる。`factory:` で始まらないので、運用の集計では開発者の確定に数えられる | 集計で窓口からの確定を分けたいなら、ops の側で接頭辞を数える |
| ロックは `$TMPDIR/daifugo-factory-judge.lock`。pid がいない、または 20 分より古いものは取り除く | 窓口の置き場所にファイルを足さないため(窓口は道具だけが書く) | 別の Mac やクラウドに移すときは、置き場所を決め直す |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| 選択肢から `hold` を外した。本文に「まだ決めないときは答えない(最後に見せてから 24 時間後に、もう一度届く)」と書く | `hold` を答えとして記録すると、依頼は答え済みになり、窓口は二度と見せない。`ref` の重複の拒否で、同じ照合の依頼を出し直すこともできない。窓口の手順は、もともと「保留は記録しない」で 24 時間後に出し直す形である |
| `extension-review` の選択肢は `proceed` だけ。`reject` は出さない | 両方が「拡張が要る」のとき、Codex の判定は `needs_review` で却下の区分を持たず、「Codex の判定の区分で却下」が実行できない。文章で答えれば記録は残る |
| `as-claude` は、Claude が CX-01 で却下し、Codex の CX-01 の判定があるときだけ出す(Codex の判定を、Claude の区分・細分・理由で `confirm_rejection` する) | 既存の確定の API で実行できるのはこの組み合わせだけ。Claude の E6 の遮断は、Codex の検査が通過だと `confirm_e6_rejection` が断る。Claude が通すときは、SPEC は Codex のもの(要素 2) |
| 一致(`judgement-confirm`)でも、選択肢は `as-codex` / `as-claude` の同じ規則で出す | 一致でも、提案者に届く理由の文は 2 つの側で違いうる。どちらの文で確定するかを選べるようにした |
| 依頼の本文に、出さなかった選択肢とその理由を 1 行で書く | 開発者が「なぜ as-codex がないのか」を、本文だけで判断できるように |
| `factory:confirm` は、依頼の答えの選択肢を、いまの照合から計算し直した選択肢と照らし、実行できなければ `NOOP choice-not-executable` | 依頼を出したあとに照合の中身が変わっても、古い計画のまま確定しないため |
| 確定の操作は、依頼が指す照合の id(Codex の検査・判定の id)で送る | サーバーの「最新の判定でなければ断る」検査が、そのまま効くため。`current` の確認とあわせて二重の守りにした |
| 窓口を読めないとき(`inbox-list` の失敗)は、依頼を足さない | 二度出さないことを優先した。審査の記録は済んでいるので、次の実行で足す |
| `--base-url` を受け付けない(宛先は `DAIFUGO_ADMIN_URL` だけ) | 「常に許可」の前方一致のあとに `--base-url` を足されると、トークンを別の宛先に送れてしまうため |
| `factory:confirm` は、`?id=` で引いた照合の番号が依頼の番号と同じことを確かめる。照合が `current` を返さなければ `ERROR server-without-current`。`factory:judge` も、`current` を返さないサーバーでは依頼を足さずに `ERROR server-without-current` で止まる | この変更より古い版のサーバーは `?id=` を無視して新しい順の一覧を返すので、別の照合で確定しかねないため(サーバーへの出荷の前後のすき間) |
| Claude の側の 1 回の呼び出しも、1 回の実行の残り時間で縮める。尽きていれば CX-01 を呼ばない(`budget-exceeded`) | Codex の側だけを縮めると、Claude の側の 2 回(各 3 分)で 10 分を超えうるため |
| `as-claude` は、Claude の利用者向けの理由が 1000 字以内で空白だけでないときだけ出す | `confirmCxRejection` は、上書きの理由が 1000 字を超えると、黙って Codex の理由で確定する。記録された Claude の判定は `parseAiJudgement` を通っているので、ふつうは満たすが、依頼に載せた文面と違う文面で確定することを確実に防ぐため |

### `claude -p` について確かめたこと(2026-12-02、この Mac、`claude` 2.1.282)

確かめたこと(テスト用の無害な文章だけを使った。作業ディレクトリは scratchpad の下の空のディレクトリ):

1. `printf 'Reply with: ok' | env -i PATH="$PATH" HOME="$HOME" USER="$USER" claude -p --model opus --tools "" --disallowedTools "mcp__*" --strict-mcp-config --setting-sources "" --disable-slash-commands --permission-mode dontAsk --system-prompt "You are a text classifier. Do not use tools. Return only JSON." --output-format stream-json --verbose --max-turns 1 --no-session-persistence`
   - すべての引数が受け付けられた(引数の誤りで止まらない)。`--max-turns` は `--help` に載っていないが、受け付けられた。
   - 最初の行は `{"type":"system","subtype":"init", ...}` で、`"tools":[]`、`"mcp_servers":[]`、`"permissionMode":"dontAsk"`、`"skills":[]`、`"slash_commands":[]`。`agents` には組み込みの 6 つの名前が並ぶが、道具がないので呼べない。`memory_paths.auto` は一時ディレクトリに対応する空の場所を指す。
   - 次の行が `assistant`(model `<synthetic>`)、最後が `{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate: OAuth session expired and could not be refreshed"}`、終了コード 1。
2. 同じ呼び方に `--json-schema '{...}'` を足すと、init の `tools` が `["StructuredOutput"]` になった(上の仮定 1 の根拠)。
3. `--tools ""` だけ(`--strict-mcp-config` なし)でも、この Mac では `"tools":[]`、`"mcp_servers":[]` だった。
4. `--input-format stream-json` で標準入力を送らずに待つと、init は出なかった(8 秒後に 1 通目を送った直後に init が出た)。プロンプトを送る前に道具を確かめることはできない。そのため、init を見て道具があれば子プロセスを止めて結果を捨て、あわせて `--tools ""` と `--permission-mode dontAsk` を重ねている。
5. 入れ子の起動: Claude アプリの中のセッション(このセッション)から、環境変数を引き継いだまま呼んでも、`env -i` で 3 つだけにして呼んでも、同じく init と認証エラーの結果が返った。入れ子であることによる起動の失敗はなかった。
6. `claude auth status` は、環境変数を引き継いでも、6 つだけ(`env -i PATH HOME USER LOGNAME TMPDIR LANG`)にしても、`"loggedIn": false`、`"authMethod": "none"` だった。`claude -p` の失敗の文は `OAuth session expired and could not be refreshed` なので、保存されたログインの期限が切れているように見えるが、原因は確かめていない。

確かめられなかったこと(未確認):

- **モデルの実際の出力**(判定の JSON が返るか、システムプロンプトのスキーマに従うか、コードブロックで包むか)。どの呼び方でも認証エラーで終わった。ログインし直すことはしていない(実装担当が行うことではないため)。
- 認証が通る状態になったとき、6 つの環境変数だけで認証が通るか。
- 判定の質(Codex と同じプロンプトで、Opus がどの程度一致するか)。
- `--setting-sources ""` のときに、ユーザーの `~/.claude/CLAUDE.md` がモデルに渡るか(init には出ない)。渡っても秘密は含まないが、確かめていない。
- 定期タスクの実行の道具が、タイムアウトで止めるときに `run-cli.mjs` の下の子プロセスまで止めるか。

ログイン後の確認(2026-12-02・設計側。開発者がターミナルで `claude auth login` を実行したあと):

- 確認用に書いた害のない提案(本番の提案ではない)1 件を、`ClaudeCliCaller` と `judgeWithClaude` に通した。サーバーと GitHub には触れていない。
- 認証は、子プロセスに渡す環境変数だけ(この実行では `PATH`、`HOME`、`USER`、`LOGNAME`、`TMPDIR` の 5 つ。`LANG` は親に設定がなかった)と `--restricted` を付けた状態で通った。
- init の検査(道具 0 個、MCP サーバー 0 個、プラグインは builtin だけ)を、2 回の呼び出しとも通った。
- E6 と CX-01 の出力は、どちらも既存の検査(`parseL3Judgment`、`parseCxJudgeOutput`、`parseAiJudgement`)を通った。結果は E6 が `clean`、CX-01 が `approve`。モデルは `claude-opus-5-5`、所要時間は E6 が約 3 秒、CX-01 が約 18 秒。
- まだ確かめていないこと: 遮断や見送りになる提案での出力、Codex との一致の程度、上の一覧の残り 2 件(`~/.claude/CLAUDE.md` がモデルに渡るか、タイムアウト時に子プロセスまで止まるか)。

### 検証

- 環境: Node v26.5.0(fnm)、pnpm 11.17.0。
- `pnpm verify`(format:check / lint / lint:design / typecheck / test / build)は終了コード 0。テストの末尾:

  ```
   Test Files  196 passed (196)
        Tests  1685 passed (1685)
  ```

- 追加したテスト
  - `packages/pipeline/src/factory.test.ts`(32 件)
    - 受け入れ条件 1: 偽の `claude`(`CLAUDE_BIN`)が、道具のある init(`tools-present`)、MCP サーバーのある init、`tool_use` を出す、init を出さない、init に `tools` がない、最初の行が JSON でない(`tools-unknown`)を返すとき、記録しない。2 件の提案の両方を試し、1 件の失敗で止まらない。
    - 受け入れ条件 2: 提案の名前・本文、モデルの理由、偽の `claude` が標準エラーに出す文、管理 API のエラーの本文に入れた目印が、`factory:judge` の標準出力・標準エラーに出ない(正常・道具あり・出力の崩れ・API の 500)。
    - 受け入れ条件 3: 偽の `claude` が記録した環境変数が許した 6 つだけ(macOS が足す `__CF_USER_TEXT_ENCODING` を除く)で、親に置いた `ADMIN_PIPELINE_TOKEN`・`ANTHROPIC_API_KEY`・`CLAUDECODE` などが渡らない。作業ディレクトリは空で、終わったら消える。提案の本文が引数に入らず、標準入力にだけ入る。
    - 受け入れ条件 4・6・9・10: 古い順に 3 件、両方の審査と記録。照合ごとに依頼 1 件(本物の `review-inbox.mjs` を一時ディレクトリで使う)、2 回目以降は足さない、何もなければ `NONE` の 1 行でモデルも Codex も呼ばない。確定待ちの段階だけの提案は審査待ちに数えない。
    - 受け入れ条件 5: 書き込みの API は `side-judgement` だけ。
    - 受け入れ条件 8: 確定を 1 回だけ行い、二度目は `NOOP not-screening`。照合が古い・審査待ちでない・答えがない・文章だけ・種類が違う・`proceed`・選択肢がもう実行できない・サーバーが確定済みと返す、のときは確定の操作を送らない。actor が `factory:` で始まらない。
    - 古い版のサーバー(`?id=` を無視して別の照合を返す、`current` を返さない)では確定も依頼もしない。Claude の呼び出しも残り時間で縮め、尽きたら呼ばない。
    - ロック(取れなければ `NONE`、いない pid の残りは取り除く)、知らない引数・重ねた引数・`--base-url` の拒否、Codex の子プロセスの引数と時間切れ、`judge` の出力の読み方。
    - 依頼の本文: 外から来た文章の行がすべて `> ` で始まる、見出しに提案の名前がない、提案者に届く通知の文面・カード・見送りの理由が載る、実行できない選択肢を出さない。
  - `scripts/review-inbox.test.ts`(4 件): `ref` の追加と表示、同じ `ref` の拒否(答え済みでも。取り下げたあとは可)、形の誤りと 2 回渡すことの拒否、ファイルの中の形の誤りを INVALID にすること。手順書の (b) の一覧の検査に `factory:confirm` の行を足した。
  - `packages/server/src/pipeline/dual-judgement.test.ts`(2 件): id で 1 件を引けること、`current` が Codex だけの再判定・Claude の再判定・確定で正しく変わること、E6 の遮断の `rejectionWording`。
  - `packages/server/src/app-server.test.ts`: `?id=` の受け付けと、形の誤りの 400。
  - 既存のテストで変えたのは、`package-scripts.test.ts` の一覧に 2 つのコマンドを足したことだけ。
- 手元のサーバーでの通し(本番・`.env.local`・Codex には触れていない): 一時 DB に確認用の提案 2 件を入れ、ビルド済みのサーバーを手元で起動した。Codex の側の記録は、管理 API に直接送って代わりにした。偽の `claude`(`CLAUDE_BIN`)で、上の登録用の 1 行と同じ形(`fnm exec ... run-cli.mjs dist/factory-judge-cli.js --inbox-dir <一時ディレクトリ>/ --skip-codex`)を実行した。
  - 1 回目: 標準出力は `JUDGED codex=0 claude=2 failed=0` / `REQUESTED 2` / 提案ごとの 2 行。標準エラーは Node の `../../.env.local not found. Continuing without it.` だけ(この worktree には `.env.local` がないため)。目印の文字列は、どちらにも 0 回。
  - 2 回目: `NONE` の 1 行。
  - 窓口に `judgement-mismatch`(選択肢 `as-codex` / `as-claude`)と `judgement-confirm` の依頼ができ、本文は上の形になった。`as-claude` を記録して `factory:confirm` を 2 回実行すると、`CONFIRMED R-… confirm_rejection`、`NOOP not-screening`。提案は `rejected`、確定の行の actor は `developer:review-inbox:R-…`、区分は Claude の `game_breaking` だった。
  - 別の一時 DB で、残りの確定の経路も通した。ずれ(Codex が通す、Claude が却下)に `as-codex` → `CONFIRMED … approve_spec`、提案は `implementing`。一致の却下(Codex が `game_breaking`/B2 と自分の理由、Claude が `game_breaking`/B1 と別の理由)に `as-claude` → `CONFIRMED … confirm_rejection`、提案の見送りの理由と確定の行の理由・細分は Claude のもの(B1 と Claude の文)になった。

### 積み残し・提案

- **[変更不可] への提案**
  1. 受け入れ条件 1 の「道具が 0 個」は、`--json-schema` の `StructuredOutput`(出力を返すためだけの道具)を許すかどうかで、出力の形の強制と両立しなくなる。いまは許さない形で実装した。実際のモデルの出力で `invalid-output` が多いようなら、「`StructuredOutput` だけを許す」に書き換えるかを開発者が決める。
- **動かす前に要ること(開発者)**
  1. この Mac の `claude -p` が認証を通る状態にする(いまは `OAuth session expired and could not be refreshed`)。そのあと、テスト用の文章か手元のサーバーで、`claude` の実際の出力が検査に通るかを確かめる(未確認)。
  2. 定期タスクの登録と「常に許可」(設計側)。実行の道具のタイムアウトに 600000 を指定できるか。
- **積み残し**
  1. 依頼を出したあとで照合が古くなった依頼(審査のやり直し、確定済み)は、取り下げない。答えても `factory:confirm` が `NOOP` を返すだけで害はないが、窓口に残る。`factory:judge` が古い依頼を取り下げる処理は、窓口に書き込む操作が増えるので入れなかった。
  2. Codex の側が要確認(拡張なし)で、Claude が通す・要確認のずれは、実行できる選択肢がなく、文章で答える依頼になる。開発者の答えを受けて確定するのは、これまでどおり `review` / `confirm`。
  3. 窓口の依頼の本文は、モデルの文章をそれぞれ 4000 字で切る。本文の上限(64 KB)を超えると `inbox-add` で失敗する(提案の本文が極端に長い場合)。
  4. 権限を絞ったトークン(G-44 で実装済みの `ADMIN_PIPELINE_JUDGE_TOKEN` など)は使っていない。PRD のとおり `ADMIN_PIPELINE_TOKEN` を使う。
  5. 古い順に 3 件を取るので、毎回失敗する提案(たとえば Codex の側が毎回 `invalid-output`)が 3 件たまると、後ろの提案に順番が回らない。失敗は出力の行に出るので気づけるが、失敗した提案を次の実行で後回しにする仕組みは入れていない。
- **触っていないもの**: dev-state(`STATUS.md`、plans)、確認の窓口の本物の置き場所、`.claude/settings*.json`、本番。

### 完了レビューへの対応(2026-12-02)

完了レビューの結果は、要件適合 PASS、品質 CHANGES REQUESTED(Important 1 件、Minor 8 件)。すべて直した。裁定(`--json-schema` を使わない、保留を選択肢にしない、`as-claude` の範囲・actor・選択肢の計算し直し・`--base-url` の拒否・古い版のサーバーへの守りを採用、依頼ファイルの真正性は検査しない)は、実装を変えずに受けた。

| 指摘 | 対応 |
|---|---|
| I-1 答えたのに確定できなかった依頼が、再び現れない | (a) 手順書(runbook-details.md §3 の 4): `NOOP` は理由を伝えて終わる。`ERROR` は種類を伝え、開発者がよいと言ったときだけ、同じコマンドをもう一度実行してよい(コマンドは何度実行しても二度は確定しない)。(b) `factory:judge` が、選択肢で答えた依頼のうち、照合がいまのもので提案が審査待ちのものを `UNCONFIRMED <依頼の番号>` の行で出す(確定はしない。`NONE` にしない)。`proceed` と文章だけの答えは出さない。同じ依頼は 24 時間に 1 回だけ出す。印は、ロックと同じディレクトリの `daifugo-factory-judge-notices.json`(依頼の番号と時刻だけ。消えても壊れても 1 回出し直すだけ)。定期タスクの手順書(judge-station.md)に「`UNCONFIRMED` の行があれば、その番号を開発者に伝える」を足した |
| M-1 build の出力が混ざる | `run-cli.mjs` で、`dist/factory-judge-cli.js` と `dist/factory-confirm-cli.js` の 2 つの入口だけ、build の出力を捨て、失敗したら `ERROR build-failed` だけを出す。`.env.local` は、ファイルがあるときだけ `--env-file` で読む(ないときの Node の注意の 1 行も出ない)。ほかの入口は変えていない |
| M-2 init の検査 | `skills`・`slash_commands` は、項目があれば空であることを求める。`plugins` は下の「指摘から変えた点」のとおり。`--restricted` を重ねた |
| M-3 モデル名と版が引用の外に入る | 依頼の本文の、引用の外に入る値(モデル名、プロンプトの版、提案の番号)は、英数字と `._:-` の 100 字まででなければ伏せる。記録する `model` も、init のモデル名がこの形でなければ使わず、指定したモデル名にする。`CLAUDE_JUDGE_MODEL` がこの形でなければ `opus` |
| M-4 孫プロセスが残る | `claude` を `detached: true` で起動し、失敗・時間切れ・親が止められたとき・本体の終了のあとに、プロセスグループごと止める。Codex の側の子プロセス(`judge`)も同じにした(`codex app-server` が残らないように) |
| M-5 `tool_result` | `tool_result`(と `_tool_result` で終わる種類)の block も `tools-present` で捨てる |
| M-6 置き場所の下位のパス | 2 つの入口は、置き場所が、すでにある通常のディレクトリ(シンボリックリンクでない)で、`.`・`..`・空の部分を含まないことを求め、なければ作らずに `ERROR config-inbox-dir`。`review-inbox.mjs` は変えていない(入口の検査で、存在しない下位のディレクトリには届かない) |
| M-7 見えない文字 | 提案者に届く文(通知の題と本文、見送りの理由、SPEC の名前と要約)が、窓口と同じ正規化(制御文字・ゼロ幅文字・双方向の制御文字を落とし、改行をそろえる)で変わる選択肢は出さず、本文に「見えない文字を含むため、この選択肢は出していない」と書く。`factory:confirm` も同じ計算をするので、その選択肢では確定しない |
| M-8 照合の一覧の失敗で結果の行が出ない | 窓口の工程(照合の一覧、`server-without-current` を含む)が失敗しても、記録した結果の行を先に出してから `ERROR <種類>` を出す |

#### 指摘から変えた点

- **M-2 のプラグイン**: 「`plugins` に値があれば捨てる」は、そのままでは実装できなかった。2026-12-02 にこの Mac で確かめると、次のどの組み合わせでも、init の `plugins` に CLI の組み込みの 3 つ(`agents-md`・`telemetry`・`plugin-authoring`、どれも `"path":"builtin"`)が入った: 既定の引数一式、それに `--restricted`、それに `--safe-mode`。値があれば捨てる形では、すべての審査が捨てられる。そこで、`path` が `builtin` のプラグインだけを許し、それ以外が 1 つでもあれば `tools-present` で捨てる形にした。プラグインの一覧そのものがない場合は通す。設計側で、この形でよいかを裁定してほしい。
- **`--restricted`**: `claude --help` の説明は「コードを実行する組み込みの道具と WebFetch を外し(`--tools` が名前を挙げない限り)、ユーザー・プロジェクト・ローカルの設定を無視する」で、OAuth やキーチェーンを読まない、とは書いていない(`--bare` の説明にはある)。上の引数一式に重ねても受け付けられ、init は `"tools":[]`・`"mcp_servers":[]`・`"skills":[]`・`"slash_commands":[]` のままだった。この Mac の `claude` は認証が通らない状態なので、`--restricted` を付けたときにログインが読まれるかは未確認(付けても付けなくても、結果は同じ認証エラー)。認証が通るようになったときに `claude-auth` で失敗するなら、この引数を外す。

#### 検証(対応のあと)

- `pnpm verify` は終了コード 0。テストの末尾は `Test Files  196 passed (196)` / `Tests  1699 passed (1699)`。
- 追加したテスト(`packages/pipeline/src/factory.test.ts`、合わせて 46 件): I-1 (b)(`UNCONFIRMED` を出す、30 分後は出さない、24 時間後にまた出す、文章だけ・`proceed`・古い照合は出さない、確定しない)、M-2(ユーザーのプラグイン・skill・スラッシュコマンドで捨てる、組み込みのプラグインだけなら通す、`--restricted` を渡し `--bare` を渡さない)、M-3(形の合わないモデル名を記録にも引数にも使わない、本文の引用の外に入る値を伏せる)、M-4(時間切れで、偽の `claude` が起動した孫プロセスも止まる)、M-5(`tool_result` で捨てる)、M-6(ない・シンボリックリンク・下位の新しいパス・`..` を拒み、ディレクトリを作らない。2 つの入口とも)、M-7(正規化で変わる文の見分け、選択肢を外して本文に理由を書く、`factory:judge` 経由でも同じ)、M-8(結果の行を出してから `ERROR admin-api-500`)、M-1(`run-cli.mjs` が 2 つの入口だけを静かに起動する)。既存のテストで変えたのは、`factory:confirm` の引数の検査のテストの置き場所を、実在するディレクトリにしたことだけ。
- M-1 の手での確認: ソースを変えたあと(build が古い状態)で `node scripts/run-cli.mjs dist/factory-confirm-cli.js --request R-20261202-abcdef --inbox-dir /nonexistent-inbox/` を実行すると、build が走り、出力は標準エラーの `ERROR config-inbox-dir` の 1 行だけだった(build の行も `.env.local` の注意も出ない)。`ERROR build-failed` の経路は、手では確かめていない。

### 再レビューへの対応(2026-12-02)

再レビューは PASS / APPROVED。M-2 のプラグインの扱い(`path` が `builtin` のものだけ許す)と `--restricted` は採用された。残った Minor のうち、次を直した。

| 指摘 | 対応 |
|---|---|
| N-1 提案の名前に見えない文字があると、選択肢がすべて消える | 見えない文字の検査の対象を、モデルが書いた文(見送りの理由、SPEC の名前と要約)だけにした。提案の名前と、通知の題と本文の決まった文は見ない(上の M-7 の対応の「通知の題と本文」は、これで置き換わる)。`factory:confirm` は同じ `planJudgementRequest` を使うので、同じ計算になる。テスト: 名前にゼロ幅文字を入れた E6 の L0 の遮断で、`as-codex`(`confirm_e6_rejection`)が残り、`factory:confirm` で確定できる |
| N-2 手順書の食い違い | runbook-details.md §0 の例外の文を、§3 の 4(`ERROR` のときは、開発者がよいと言えばもう一度実行してよい)に合わせた。`UNCONFIRMED` のあとは、定期タスク(審査)のセッションは出力をそのまま返すだけで確定のコマンドを実行せず、確定のやり直しは設計側のセッションが開発者に確かめてから `factory:confirm` を同じ依頼の番号で行う、と judge-station.md と runbook-details.md に書いた。judge-station.md の手順は「出力をそのまま返す」に 1 本化した |
| N-3 間引きの印の時刻が、いまより先 | 印の時刻がいまより先なら、知らせる側に倒す。テストを 1 件足した |

- 積み残し(再レビューの Minor。直していない)。
  - N-4: 親のプロセスが SIGKILL で止められると、別のプロセスグループにした `claude` と `judge` は残る(SIGTERM・SIGINT・SIGHUP なら止まる)。残った `claude` の結果は記録されず、`judge` の記録はサーバーが重複を断る。一時ディレクトリは残る。本体の終了のあとにもグループを止めるので、pid が使い回された場合に、同じ利用者の別のグループへ届く余地が理論上ある。
  - N-5: `ERROR build-failed` の経路は、実行では確かめていない。build の失敗の理由は出力しないので、原因は手で build して調べる。
- `pnpm verify` は終了コード 0。テストの末尾は `Test Files  196 passed (196)` / `Tests  1702 passed (1702)`。
