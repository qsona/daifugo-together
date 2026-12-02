# 審査の工程の定期タスク(手順書)

Claude アプリの定期タスクのセッションが読む。このセッションは、過去の会話を覚えていない。この文書だけで進める。**ほかのファイルは読まない。**

1. 次のコマンドを、そのまま 1 回だけ実行する。実行の道具のタイムアウトは `600000`(10 分)を指定する。`cd` はしない。引数を足したり変えたりしない。

   ```sh
   fnm exec --using=26 node /Users/qsona/projects/daifugo-together/packages/pipeline/scripts/run-cli.mjs dist/factory-judge-cli.js --inbox-dir /Users/qsona/dev-state/daifugo-together/inbox/
   ```

2. 出力に `NONE` の行があれば、`NONE` とだけ返して終わる。
3. それ以外なら、出力をそのまま返して終わる(`UNCONFIRMED` の行も、そのまま返す)。出力の行の意味を調べたり、ほかのコマンドを実行したりしない。確定のコマンドは実行しない。

---

以下は、定期タスクのセッションは読まなくてよい(設計側と開発者のための説明)。

## このコマンドがすること

[PRD](../specs/2026-12-02-factory-judge-station.md)。`factory:judge` の 1 回分である。

1. 審査を待つ提案を、古い順に 3 件まで取る(Codex の側は `/admin/pipeline/screening` の E6・CX-01 の段階、Claude の側は `/admin/pipeline/side-judgements/pending`)。
2. Codex の側を、既存の `judge` を提案 1 件に絞った子プロセスで実行する。Claude の側を、`claude -p` を道具なしで呼んで実行する。どちらも既存の API で記録する。
3. 照合が済み、提案がまだ審査待ちで、照合がいまのもの(サーバーの `current`)で、まだ依頼にしていない照合を、確認の窓口に依頼として足す(`--ref reconciliation:<番号>`)。
4. 提案の状態は変えない。確定は、開発者が窓口で答えたあとに、窓口のセッションが `factory:confirm` で行う([runbook-details.md](../review-inbox/runbook-details.md) §3)。

出力は、次の形だけである。提案の本文・名前、モデルが書いた文章、管理 API の応答の本文は出さない。

```text
JUDGED codex=2 claude=3 failed=1
REQUESTED 2
01M8RNMWMYHSGW1YRQWAD82GG3	codex:recorded	claude:recorded	request:R-20261202-ab12cd
01M8RNMWNJSR15TZ0V9XXW7B4Y	codex:skipped	claude:failed(tools-present)	request:-
```

- 各列の値: `-`(対象でない)、`recorded`、`skipped`(Codex の側にすることがなかった)、`deferred`(時間の上限で、次の実行に回した)、`failed(<エラーの種類>)`。依頼の列は、足した依頼の番号か `-` か `failed(...)`。
- 全体が失敗したときは、標準エラーに `ERROR <エラーの種類>` の 1 行を出し、終了コード 1 で終わる。審査を記録したあとで、照合の一覧や窓口の工程が失敗したときは、記録した結果の行を先に出してから `ERROR` を出す。
- `UNCONFIRMED <依頼の番号>`: 選択肢で答えたのに、照合がいまのもので提案が審査待ちのまま(`factory:confirm` が実行されなかった、失敗した)の依頼。確定はしない。同じ依頼は 24 時間に 1 回だけ出す(印は `$TMPDIR/daifugo-factory-judge-notices.json`。消えても壊れても、次に 1 回出し直すだけ。印の時刻がいまより先なら出す)。
  - 定期タスク(審査)のセッションは、この行をそのまま返すだけで、確定のコマンドは実行しない。確定をやり直すのは設計側のセッションで、開発者に確かめてから、`factory:confirm` を同じ依頼の番号で実行する([runbook-details.md](../review-inbox/runbook-details.md) §0 の表の形)。
- ほかの実行がロックを持っているとき(`$TMPDIR/daifugo-factory-judge.lock`)は、`NONE` を返す。止まった実行の残り(pid がいない、20 分より古い)は取り除く。
- ソースが前回の build より新しいときは、最初の実行で build する。build の出力は捨て、失敗したときだけ `ERROR build-failed` を出す。`.env.local` がないときの Node の注意の 1 行も出さない(`run-cli.mjs` が、この 2 つの入口だけ、ファイルがあるときに `--env-file` で読む)。
- 置き場所(`--inbox-dir`)は、すでにある通常のディレクトリでなければならない(作らない)。なければ `ERROR config-inbox-dir`。
- 管理 API の宛先(`DAIFUGO_ADMIN_URL`、なければ `ADMIN_PIPELINE_URL`)がなければ、手元の既定値に向けずに `ERROR config-admin-url` で止まる(2026-12-02、承認の連鎖の完了レビューの M-2)。
- リポジトリの現在のブランチが `main` でない、または `packages/` の下と `scripts/review-inbox.mjs`・`pnpm-lock.yaml`・`tsconfig.base.json` にコミットしていない変更があるときは、build も実行もせずに `ERROR checkout-not-clean` で止まる(同じく H-3)。

主なエラーの種類:

| 種類 | 意味 |
|---|---|
| `tools-present` | `claude -p` の init に道具か MCP サーバーがあった、またはモデルが道具を使おうとした。その審査は記録していない |
| `tools-unknown` | 最初の出力が init でない、または init に道具の一覧がない。記録していない |
| `claude-auth` | `claude` がログインしていない(下の「準備」) |
| `claude-missing` / `claude-timeout` / `claude-exit` / `claude-error` | `claude` がない、3 分(または 1 回の実行の残り時間)を超えた、異常終了、エラーの結果 |
| `budget-exceeded` | 1 回の実行の時間の上限に達したので、CX-01 を呼ばなかった(記録していない。次の実行が続ける) |
| `server-without-current` | 照合の一覧が `current` を返さない(この変更より古い版のサーバー)。依頼を足さずに止まる |
| `invalid-output` | モデルの出力が、Codex の側と同じ検査に通らなかった |
| `codex-missing` / `codex-timeout` / `codex-exit` / `codex-failed` | Codex の側の失敗(既存の `judge` の失敗を分類したもの) |
| `admin-api-<番号>` / `network` | 管理 API の失敗 |
| `inbox-list` / `inbox-add` | 確認の窓口の読み書きの失敗(窓口を読めないときは、依頼を足さない) |
| `config-inbox-dir` | 置き場所がない、ディレクトリでない、シンボリックリンク、`.`・`..`・空の部分を含む |
| `build-failed` | 実行の前の build が失敗した |

## 時間

- 1 回の実行で扱う提案は 3 件まで(`--limit`)。8 分(`FACTORY_JUDGE_BUDGET_MS`、既定 480000)を過ぎたら新しい審査を始めず、`deferred` にして次の実行に回す。そのあと、依頼を足す工程は続ける。
- Codex の側は、提案 1 件の子プロセスを 5 分で止める。Claude の側は、`claude -p` の 1 回を 3 分で止める。どちらも、1 回の実行の残り時間がそれより短ければ、残り時間で止める。
- 定期タスクの実行の道具のタイムアウトは、既定で 2 分である。上の手順で `600000` を指定する。それでも途中で止められた場合: コマンドが SIGTERM・SIGINT・SIGHUP を受け取れば、子プロセスを止めてロックを外す。受け取れずに止まった場合(実行の道具が、`run-cli.mjs` の下の子プロセスまで止めるかは未確認)でも、ロックは pid がいなければ次の実行が取り除く。審査の記録は提案ごとに済んでいるので、残りは次の実行が続ける。

## 許可

- 定期タスクの「常に許可」にするのは、上のコマンド 1 つだけである(設定ファイルには足さない。G-75)。
- 前方一致で許すと、後ろに引数を足されうる。コマンドは、`--inbox-dir`・`--limit`(3 桁まで)・`--skip-codex`・`--skip-claude` のほかの引数と、同じ引数の重ね書きを拒む。管理 API の宛先(`--base-url`)は受け付けない(宛先は `.env.local` の `DAIFUGO_ADMIN_URL` だけ)。
- `factory:confirm` は「常に許可」にしない(G-80)。

## 道具を持たない審査(Claude の側)

`claude -p` を、次の引数で呼ぶ。プロンプト(提案の本文を含む)は標準入力だけで渡す。

```text
claude -p --model <CLAUDE_JUDGE_MODEL、既定 opus> --system-prompt <固定の指示と出力の JSON Schema>
  --tools "" --disallowedTools "mcp__*" --strict-mcp-config --setting-sources ""
  --disable-slash-commands --permission-mode dontAsk --restricted
  --output-format stream-json --verbose --max-turns 1 --no-session-persistence
```

- 最初の出力(`system`/`init`)の `tools` と `mcp_servers` が、どちらも空の配列でなければ、子プロセスを止めて記録しない。`skills`・`slash_commands` も、項目があれば空であることを求める。`plugins` は、CLI に組み込まれたもの(`path` が `builtin`)だけを許す(どの引数でも組み込みの 3 つが出て、外せないため)。`agents` は見ない。応答に `tool_use` や `tool_result` の block があれば、同じく捨てる。止めるときは、プロセスグループごと(孫プロセスまで)止める。
- 記録するモデル名は、英数字と `._:-` の 100 字までの形だけ(合わなければ、指定したモデル名)。`--json-schema` は使わない(使うと、出力のための道具 `StructuredOutput` が `tools` に入り、道具が 0 個でなくなるため)。出力の形は、システムプロンプトに JSON Schema を書いて伝え、Codex の側と同じ検査(`parseL3Judgment`・`parseCxJudgeOutput`)に通す。
- 子プロセスの環境変数は `PATH`・`HOME`・`USER`・`LOGNAME`・`TMPDIR`・`LANG` だけ。管理 API のトークンや、`CLAUDE_*`・`ANTHROPIC_*` は渡さない。作業ディレクトリは、呼び出しごとに作る空の一時ディレクトリ(終わったら消す)。
- `claude` は `CLAUDE_BIN` で差し替えられる(テスト用)。

## 準備(開発者)

- この Mac の `claude` が、子プロセスの環境変数(上の 6 つ)だけで認証できること。2026-12-02 の確認では、Claude アプリの中のセッションから呼んだ `claude` は、環境変数を引き継いでも 6 つだけにしても、`claude auth status` が `"loggedIn": false`、`claude -p` の結果が `Failed to authenticate: OAuth session expired and could not be refreshed` だった。原因は確かめていない(保存されたログインの期限切れに見えるが、未確認)。動かす前に、ターミナルで `claude auth status` と、テスト用の文章での `claude -p` が通ることを確かめる。開発者がターミナルで `claude auth login` を実行したあと(2026-12-02)は、同じセッションから呼んで、渡す環境変数だけで認証が通り、審査の出力が検査を通った。ふたたび `claude-auth` が出たら、ターミナルで `claude auth login` をやり直す。
- Codex の側は、既存の `judge` と同じ準備(ChatGPT アプリ同梱の Codex、ログイン)。
- リポジトリの根の `.env.local` に `ADMIN_PIPELINE_TOKEN` と `DAIFUGO_ADMIN_URL`([e6-local-screening.md](../runbooks/e6-local-screening.md))。
- 定期タスクの登録は、設計側のセッションが行う。
