# 実装の工程: Codex の sandbox の読み取りを絞る

- 状態: **対象がなくなった(2027-01-01、G-126・G-127)。** 実装の工程が `codex` を使わなくなったので、`main` に取り込む必要がない。開発者の判断でやめ、途中の変更も消した(2027-01-01)。Codex に戻す場合は、この仕様から作り直す
- 前提の PRD: [2026-12-02-factory-implementation-station.md](2026-12-02-factory-implementation-station.md)(§8 の「実際の codex で確かめること」の結果から生まれた)
- 進め方: [implementation-guide.md](../implementation-guide.md)

## 1. 背景と目的 [変更不可]

開発者が「`codex exec` は ChatGPT のログインのまま動かす」と決めた(2026-12-03)ので、設計側が、実際の `codex`(0.146.0)で実装の工程の sandbox を確かめた。4 つの問題が見つかった。

1. **起動ごとの確かめの引数が受け付けられない。** `codex sandbox --cd <dir>` は、0.146.0 では `--permission-profile <NAME>` を一緒に渡さないとエラーになる。いまの `codexProbeArguments` のままでは、工程は毎回 `sandbox-unverified` で止まる。
2. **Codex の sandbox は、ディスクを広く読める。** いまの設定(`--sandbox workspace-write`)では、通信と作業ディレクトリの外への書き込みは止まるが、model が実行するコマンドから、`~/.codex/auth.json`(開発者の ChatGPT のログイン)、主のチェックアウトの `.env.local`(管理 API のトークン)、`~/.ssh`、`~/.config/gh/hosts.yml`、確認の窓口の依頼を読めた。SPEC はエンドユーザーの提案から作るデータで、PR は公開のリポジトリに、開発者が見る前に push される。push の前の秘密の検査は、値そのものと決まった形しか見ない(符号化した値は通る)。
3. **`-c` の key の名前が誤っていても、`codex` は黙って無視する。** `--strict-config` を付けると、知らない key をエラーにする。
4. **開発者の skill が読み込まれる。** `--ignore-user-config` を付けても、model には開発者の Codex の skill(20 個ほど)の名前と説明が渡っている。開発者の全体の指示(`~/.codex/AGENTS.md`)は渡っていなかった。

目的は、実装の工程の定期タスクを登録できる状態にすることである。そのために、model が実行するコマンドから読める範囲を、実装に要るものだけに絞る。

## 2. ユーザー体験 [変更不可]

- エンドユーザー: 変わらない。
- 開発者: 変わらない(工程の出力、依頼の形、手順書のコマンドは同じ)。

## 3. 受け入れ条件 [変更不可]

1. `codex exec` の model が実行するコマンドと、起動ごとの確かめのコマンドが、同じ読み取りの制限の下で動く。その中から、次のどれも読めない(ディレクトリの一覧も、ファイルの中身も)。
   - `CODEX_HOME`(既定 `~/.codex`)の下
   - 主のチェックアウト(`.env.local` を含む)
   - `~/.ssh`、`~/.config`、`~/.zshrc` など、ホームの下の、実装に要らない場所
   - 確認の窓口の置き場所
   - 作業の根のうち、いまの `codex-…/` 以外(状態ファイル、`publish/`、`accepted/`、前の `codex-…/`)
2. 同じ制限の下で、外への通信と、いまの `codex-…/` の外への書き込みが失敗し、`codex-…/` の中への書き込みが成功する(いままでと同じ)。
3. 起動ごとの確かめが、1 と 2 を毎回確かめる。読めてはいけない場所は、実際にあるファイルを 3 つ以上試す(`CODEX_HOME` の `auth.json`、状態ファイル、主のチェックアウトの `package.json` など、必ずあるもの)。結果は「読めた・読めなかった」だけで、中身も大きさも出さない。1 つでも読めたら `sandbox-unverified` で止まり、Codex を起動しない。
4. 同じ制限の下で、プロンプト(cx02-v6)が Codex に実行させる 4 つのコマンドが、既存のルール(`r0001-eight-cut`)に対して通る: `pnpm exec prettier --write`(2 ファイル)、`pnpm --filter @daifugo/core build`、`pnpm --filter @daifugo/rules typecheck`、`pnpm exec vitest run`(そのルールのテスト)。
5. `codex exec` に `--strict-config` を付ける。知らない key で `codex` が止まったときは、工程はそのジョブを進めず、失敗の種類を出す。
6. `codex` に渡す `PATH` は、親のものをそのまま渡さず、要るディレクトリだけで組み立てる。
7. 開発者の skill を外せるかを調べ、外せるなら外す。外せないなら、その事実と、読み取りの制限の下で skill の本文を読めないことを、実装記録に書く。
8. `pnpm verify` が通る。既存の `implement:*`(開発者のセッションの経路)の動きは変わらない。

## 4. スコープ外 [変更不可]

- 定期タスクの登録、本番、GitHub への書き込み、本物の確認の窓口。どれも実装担当は触れない。
- model を呼ぶ `codex exec` の実行。設計側が、実装のあとで行う。
- 検収の sandbox(`factory-sandbox.ts` の `sandbox-exec` の profile)の変更。
- プロンプトの本文(規則、実行するコマンド)の変更。受け入れ条件 4 が、いまのコマンドのままで満たせないときは、変えずに設計側へ報告する。
- サーバーの変更。

## 5. 詳細仕様 [変更可・記録必須]

### 5.1 設計側が確かめたこと(2026-12-03、この Mac、`codex` 0.146.0)

model を呼ばない `codex sandbox` で確かめた。作業ディレクトリは、main の clone に install したものである。

- `codex sandbox -c sandbox_mode="workspace-write" …`(`--cd` なし、cwd を作業ディレクトリにする)は動き、確かめのスクリプトは `{"network":false,"outsideWrite":false,"insideWrite":true,"tmpWrite":false}` を返した。sandbox の外では 4 つとも `true`。
- 設定ごとの対照: `network_access=true` で `network` が `true`、`sandbox_mode="read-only"` で `insideWrite` が `false`、`exclude_tmpdir_env_var`・`exclude_slash_tmp` を外すと `tmpWrite` が `true`。値の型の誤り(`network_access="maybe"`)はエラーになる。知らない key は、`codex sandbox` では黙って無視される。`codex exec --strict-config` では `unknown configuration field` で止まる。
- いまの設定では、`~/.codex` の一覧、`~/.codex/auth.json`、主の `.env.local`、`~/.ssh` の一覧、`~/.zshrc`、窓口の一覧、`~/.config/gh/hosts.yml` を読めた(大きさと件数だけを見た)。`codex exec` の model が実行したコマンドでも、同じ結果だった。
- 別のセッションにしたプロセス(`detached`)は、`codex sandbox` が終わったあとも残った(親は 1)。sandbox の制限は付いたままである。
- **permission profile**(公式の文書では Beta。`sandbox_mode`・`sandbox_workspace_write` とは併用しない、と書いてある)で、読み取りを絞れた。次の形で、受け入れ条件 1・2・4 に当たる結果が出た。

  ```text
  codex sandbox --cd <ws> -P factory
    -c 'permissions.factory.filesystem={":minimal"="read", ":workspace_roots"={"."="write"},
        "<node の置き場所>"="read", "/System"="read", "/usr/local/bin"="read",
        "<HOME>/Library/pnpm"="read", "/Library/Developer/CommandLineTools"="read"}'
    -c 'permissions.factory.network.enabled=false'
    -- /bin/zsh -lc '<コマンド>'
  ```

  - 渡した `PATH` は `<node の bin>:<HOME>/Library/pnpm/bin:/usr/bin:/bin`。
  - 読めなかった(`EPERM`): 上に挙げた 7 つと、作業の根に当たる場所の一覧。読めた: `/etc/passwd`。
  - 通信は `EPERM`・`ENOTFOUND`、外への書き込みは `EPERM`。
  - 4 つのコマンドは、`r0001-eight-cut` に対してすべて終了コード 0(テストは 6 件 passed)。
- profile を決めるまでに分かったこと:
  - `":minimal"` だけでは、node が `/System/Library/OpenSSL/openssl.cnf` を読めずに止まる。
  - ホームを `"deny"` にする形は使えない(node が、パスの途中の `/Users/<名前>` を `lstat` できずに止まる)。許す場所を並べる形にする。
  - `pnpm --filter … build`(`pnpm run`)は、node が `sh` を `PATH` から探す。読めないディレクトリが `PATH` の途中にあると、`spawn EPERM` で止まる(`/bin/sh` と絶対パスで書けば動く)。Codex は、コマンドを `/bin/zsh -lc` で実行するので、`/etc/paths` 由来のディレクトリ(`/usr/local/bin`、`/System/Cryptexes/App/usr/bin` など)が `PATH` の前に足される。`/System` と `/usr/local/bin` を読めるようにすると通った。
  - `codex exec` に同じ profile を渡す形(`-c default_permissions="factory"` と、`--sandbox`・`sandbox_workspace_write.*` を外したもの)は、`--strict-config` 付きで受け付けられた。ただし、そのときは親の `PATH` をそのまま渡していたので、`pnpm --filter @daifugo/core build` は `spawn EPERM` で止まった(受け入れ条件 6 の理由)。
  - profile の中では、`git` は動かない(`~/.gitconfig` を読めない)。プロンプトは git を使わせないので、そのままでよい。
- `web_search="disabled"` では、Web 検索の道具がない(model が「ない」と答え、`web_search` の項目も出ない)。対照として `web_search="live"` では、`web_search` の項目が出た。
- 作業ディレクトリの `AGENTS.md` と `.agents/skills/` は読み込まれる(いまの「起動のたびに取り除く」は要る)。MCP の道具はなかった。

### 5.2 変えること

- `codex-exec.ts` の `codexSandboxOverrides`・`codexExecArguments`・`codexProbeArguments` を、permission profile の形にする。`sandbox_mode`・`--sandbox`・`sandbox_workspace_write.*` と併用しない。`shell_environment_policy.*`、`approval_policy`、`web_search`、`mcp_servers`、`--ephemeral`、`--ignore-user-config`、`--ignore-rules` は残す。
- profile に入れる場所は、5.1 の形を出発点にして、実行時に決まるもの(node の置き場所、`pnpm` の置き場所)は実パスで組み立てる。パスに TOML の文字列として危ない文字(`"`、`\`、改行)があれば、起動せずに止まる。
- 起動ごとの確かめのスクリプト(`codex-sandbox-probe.mjs`)に、読めてはいけない場所の確かめを足す(受け入れ条件 3)。
- 確かめと `codex exec` に渡す `PATH` を、同じ関数で組み立てる。
- `--strict-config` を足す。
- 手順書([implementation-station.md](../factory/implementation-station.md))の「Codex の sandbox」を、新しい形に書き換える。

### 5.3 実装担当が実行してよいもの

- `codex sandbox …`(model を呼ばない)。作業ディレクトリは、一時ディレクトリに作った main の clone に限る。主のチェックアウトと `~/.codex` には書かない。
- `codex --help`、`codex exec --help`、`codex sandbox --help`、`codex features list` など、model を呼ばず、何も書き換えないもの。サブコマンドを推測で呼ばない(`--help` で確かめてから)。
- 読めるかどうかの確かめでは、中身を出力に残さない(読めたかどうかだけ)。
- 実行してはいけないもの: プロンプトを渡す `codex exec`、`codex login`・`logout`、`~/.codex` の下の書き換え。

## 6. 技術設計メモ [参考]

- 公式の文書: <https://learn.chatgpt.com/docs/permissions>(permission profile)、<https://learn.chatgpt.com/docs/config-file/config-reference>。profile の key は `[permissions.<name>]` の `filesystem`・`network`、選ぶ key は `default_permissions`。パスの印は `:root`・`:minimal`・`:workspace_roots`・`:tmpdir`・`:slash_tmp`、強さは `read`・`write`・`deny`。文書の要約から取った名前なので、実際の `codex` で確かめる。
- `codex sandbox --log-denials` は、断られた操作を終了後に出す(profile を詰めるときに使える)。標準出力をファイルに向けると、そのファイルの属性を読めずに node が落ちることがあった(パイプで受ける)。
- 残るプロセスについて: 工程は、Codex を起動するたびに使ったことのない名前の `codex-…/` を作るので、残ったプロセスが書けるのは消したあとの古い場所だけである(G-99)。この PRD では扱わない。

## 7. 未決事項

1. profile が Beta であること。`codex` の版が変わって key の形が変わると、`--strict-config` と起動ごとの確かめで止まる(黙って緩むことはない、という作りにする)。
2. `/System`、`/usr/local/bin`、`<HOME>/Library/pnpm`、`/Library/Developer/CommandLineTools` を読めるままにすること。秘密を置く場所ではないと見ているが、より狭くできるなら狭くする。

## 8. 実装記録(実装担当が記入)
