# E13 本番運用手順

## 本番構成

- URL: `https://daifugo-together.fly.dev/`
- Fly app: `daifugo-together`
- primary region: `nrt`
- Machine: shared CPU 1 / 512MB / 1台
- Volume: `daifugo_data` / 1GB / `/data`
- Database: `/data/daifugo.sqlite`

進行中の部屋とタイマーは単一Nodeプロセス内にある。Machineを2台以上に増やさず、`fly scale count 1`を維持する。SQLiteも単一Volumeを使うため水平スケールはできない。

## 初回構築

```sh
fly apps create daifugo-together --org personal
fly volumes create daifugo_data \
  --app daifugo-together \
  --region nrt \
  --size 1 \
  --count 1 \
  --yes
fly deploy --remote-only --ha=false --wait-timeout 10m
fly scale count 1 --app daifugo-together
```

`fly.toml`の`DATABASE_PATH=/data/daifugo.sqlite`と`[[mounts]] destination="/data"`は一緒に保つ。片方だけ変えると、再デプロイ時にDBが消える構成になり得る。

## 出荷(CD)の仕組み

`main`へのpushだけでは本番に出ない。`pnpm release`(`scripts/release.sh`)が`origin/main`を`release`ブランチへfast-forward pushし、`release`へのpushで`CI`が成功すると、`.github/workflows/deploy.yml`がその`head_sha`だけをデプロイする。PR上のCI、失敗したCI、`release`以外のブランチのCIからはdeploy jobが実行されない。

AIが出荷してよい条件、出す前の検証(ローカルで行う)、出した後の確認は`AGENTS.md`の「本番への出荷」にある。時間帯の制限はない。

Claude Codeのauto modeでは、本番デプロイにつながるコマンド(`pnpm release`、`gh run rerun`によるデプロイの再実行)を分類器が止める(2026-12-03に両方とも拒否された)。開発者が主のチェックアウトの`.claude/settings.local.json`(gitに入らない)の`permissions.allow`に`Bash(pnpm release:*)`・`Bash(pnpm -s release:*)`・`Bash(scripts/release.sh:*)`を足し、2026-12-03にAIの`pnpm release`が通ることを確かめた。この許可は主のチェックアウトだけに効き、`.claude/worktrees/`の下のworktreeには効かない。`gh run rerun`は許可していない。AIは自分の権限設定を変えない。

GitHubの設定(2026-12-03に実際の状態を確認):

- Environment `production`。保護ルールはdeployment branch policyだけで、`main`に限っている。`deploy.yml`は`workflow_run`で起動し、既定ブランチ(`main`)の上で動くので、`release`ではなく`main`で正しい。承認者は置いていない。
- Environment secret `FLY_API_TOKEN`: app限定・90日期限のFly deploy token。名前は`github-production`。
- `main`と`release`にブランチ保護・rulesetはない(ゲートは取り決めで守る方針。`docs/software-factory-design.md` P5)。

## デプロイ用トークンの入れ替え

`FLY_API_TOKEN`は、この開発者のMacのlaunchd(`com.qsona.daifugo-fly-token-rotation`、毎週月曜10:00。寝ていて逃した回は起きたときに実行)が`scripts/rotate-fly-deploy-token.mjs`で入れ替える。人もAIも、トークンの値を見ない。

- 毎回、`fly auth whoami`と`gh auth status`でログインが切れていないかを確かめる。
- 有効な`github-production`トークンの期限まで60日を切っていたら、新しいトークン(期限90日)を作る。新トークンで`fly status`が通ることを確かめてから`gh secret set`の標準入力へ渡し、古いトークンを失効させる。値は標準出力・ログ・ファイルに出さない。secretの更新に失敗したら、作ったトークンを失効させて古いものを残す。
- 失敗したら、確認の窓口(dev-stateの`inbox/`)に`human-task`を1件出し、macOSの通知を出す。
- ログ: `~/Library/Logs/daifugo-fly-token-rotation.log`(IDと期限だけが出る)。

```sh
scripts/install-fly-token-rotation.sh              # 登録(登録済みなら置き換え)
scripts/install-fly-token-rotation.sh --uninstall  # 登録を外す
node scripts/rotate-fly-deploy-token.mjs --dry-run # 判定だけ
node scripts/rotate-fly-deploy-token.mjs --force   # 期限に関係なくすぐ入れ替える
fly tokens list --app daifugo-together             # 期限と失効の確認
```

前提: このMacの`fly`と`gh`がログイン済みであること。どちらかのログインが切れたときは、開発者がログインし直す。2026-12-03に登録し、`--force`で1回入れ替えた(新トークン`2jb4bnO8…`、期限2027-03-03。2026-12-03の出荷(deploy run `47100144178`)で、Actionsが新トークンでデプロイできることを確かめた)。

## 稼働確認

```sh
curl --fail https://daifugo-together.fly.dev/health
fly status --app daifugo-together
fly checks list --app daifugo-together
fly volumes list --app daifugo-together
```

通常時は`{"status":"ok","db":"ok"}`、SIGTERM後のdrain中はHTTP 200のまま`{"status":"draining","db":"ok"}`を返す。DB疎通に失敗した場合だけHTTP 503と`{"status":"error","db":"error"}`を返す。

3戦セットを実経路で完走する確認:

```sh
node scripts/verify-production-set.mjs \
  https://daifugo-together.fly.dev
```

本番DBの件数確認は、Machine上の本番依存を使ってreadonly接続する。WALファイルを直接コピーしない。

```sh
fly ssh console --app daifugo-together
node --input-type=module -e '
import { createRequire } from "node:module";
const require = createRequire("/app/packages/server/package.json");
const Database = require("better-sqlite3");
const db = new Database("/data/daifugo.sqlite", { readonly: true });
console.log(db.prepare("select count(*) as count from set_results").get());
db.close();
'
```

## ルール提案データをローカルへ同期

ルール提案の再現調査では、次のコマンドで本番の提案、L0–L3検査記録、
AI・開発者の判定履歴、実装ジョブだけを専用のローカルDBへ同期する。

```sh
pnpm sync:production-proposals
DATABASE_PATH="$PWD/data/production-proposals.sqlite" pnpm start
```

同期処理は本番DBをreadonlyで一貫したスナップショットとして読み取る。
`users`テーブル、対局、評価、イエローカード、異議申立ては取得しない。
提案者、検査対象ユーザー、判定者の識別子はすべてローカル専用の
「本番提案データの神」ユーザーへ置き換える。

既に同期先DBがある場合は、検証済みの新しいDBへ丸ごと入れ替え、
直前のDBを`data/production-proposals.sqlite.backup`へ保存する。
別のFly appや保存先を使う場合は`--app`、`--database`で指定する。

```sh
pnpm sync:production-proposals -- --app daifugo-together \
  --database data/production-proposals.sqlite
```

## ログ

```sh
fly logs --app daifugo-together
fly logs --app daifugo-together --no-tail
```

アプリのJSONログで主に見る`event`:

- `server_listening`: 起動完了
- `server_drain_started` / `server_drain_completed`: graceful restart
- `server_drain_failed`: drain失敗
- `socket_internal_error`: Socket処理、タイマー、永続化の予期しない例外
- `ai_fallback`: partial-search・heuristic・watchdogなど、通常完了以外のAI手番。room/set/game/turnの識別子も含む
- `ai_turn_summary`: AI手番があった1分間の件数、fallback内訳、mode内訳、world数・候補評価数・模擬手数、queue/setup/search/wall time・playout数、worker再利用数の平均/P95/最大
- `uncaught_exception`: 未捕捉例外。直後にMachineが再起動したかも確認する

`CI`と`Deploy production`のworkflowの失敗は、`.github/workflows/discord-ci-notify.yml`がDiscordへ通知する。アプリ内の障害(上のログの事象)は自動では通知されない。ルールの自動無効化の通知は、本番に`RULE_ALERT_DISCORD_WEBHOOK_URL`を設定すると届く([production-alerting.md](production-alerting.md))。

## 手動デプロイとdrain確認

```sh
fly deploy \
  --remote-only \
  --ha=false \
  --image-label "$(git rev-parse HEAD)" \
  --wait-timeout 10m
```

対局中デプロイの確認は、別端末で`verify-production-set.mjs`を開始してから上記を実行する。デプロイ中に次を確認する。

1. `/health`がdrain中も200を返す。
2. 新規create/join/start/continueは`server is draining`で拒否される。
3. 進行中ゲームが完了し、`set_results`が1件増える。
4. ログに`server_drain_started`と`server_drain_completed`が順に出る。
5. 復帰後に新しい部屋を作れる。

## ロールバック

Flyには専用のrollbackコマンドはない。直前の正常イメージを再デプロイする。

```sh
fly releases --app daifugo-together --image
fly deploy \
  --app daifugo-together \
  --image registry.fly.io/daifugo-together:PREVIOUS_IMAGE_TAG \
  --strategy rolling \
  --wait-timeout 10m
curl --fail https://daifugo-together.fly.dev/health
fly status --app daifugo-together
fly logs --app daifugo-together --no-tail
```

ロールバックで戻るのはコンテナイメージだけで、SQLiteのデータ、DBスキーマ、secret、`fly.toml`由来の現在の設定は戻らない。破壊的マイグレーション導入後は別の復旧手順が必要になる。古いイメージはレジストリから永久には保持されない。

コマンドはFly公式の[Rollback Guide](https://fly.io/docs/blueprints/rollback-guide/)と[`fly releases`](https://fly.io/docs/flyctl/releases/)を2026-07-27に確認した。
