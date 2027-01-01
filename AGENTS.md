# Codex へのプロジェクト指示

## PR を使用する範囲

PR を作成するのは、原則としてルール実装のワークフローだけとする。ルール実装では、そのワークフローおよび `implement-rule` skill の指示に従って PR を作成し、人間によるレビューとマージを待つ。

ルール実装以外の通常の実装では PR を作成しない。作業ブランチを使用した場合は、必要な実装と検証が完了したらローカルで `main` へマージし、`main` をリモートへ push する。最初から `main` 上で作業している場合は、同じ条件を満たした時点で変更を `main` に直接 commit し、リモートへ push する。

## `main` への取り込み

`main` への取り込みは比較的気軽に行ってよい。原則として、依頼された作業の実装と必要なテストが完了したら、ユーザーへあらためて確認せずに `main` への commit またはマージと push まで行う。

長期間にわたる作業では、依頼全体の完了を待たず、機能や工程などの区切りがよい時点で `main` へ取り込む。その時点の変更が独立して動作し、必要な検証を通過していることを確認する。

ただし、ユーザーがマージまたは push しないよう明示した場合、未解決の重要な問題や失敗した必要なテストがある場合、または個別のワークフローで PR や人間によるマージが明示的に必要とされている場合は、その指示を優先する。ブランチ保護など、リポジトリで強制される制約も回避しない。

## `main` push guard

- cloneごとに一度`pnpm hooks:install`を実行し、リポジトリ管理の`pre-push` hookを有効にする。状態は`pnpm hooks:check`で確認する
- `main`へのpushは、`main`をcheckoutしているworktreeから`git push origin main`で行う。`HEAD:main`、作業ブランチからの`branch:main`、作業ブランチのworktreeからの`git push origin main`は禁止する
- `--no-verify`でhookを回避してはならない。hookが拒否した場合は、ローカル`main`への取り込みと実行worktreeを修正する

## 本番への出荷(`release`)

AI は、開発者の了承を待たずに `main` を本番へ出荷してよい(2026-12-03 開発者決定、decision-log G-113)。`main` への push だけでは本番に出ない。出荷は `release` ブランチへの fast-forward push で起き、`release` の CI が成功すると `deploy.yml` が Fly へデプロイする。次の条件をすべて満たしたときに出す。

1. **出すもの**: `origin/main` の先端。その commit の `main` の CI(`ci.yml`)が成功していること。出荷の単位は `main` 全体なので、自分以外の未出荷の commit も一緒に出る。`git log --oneline origin/release..origin/main` で中身を確かめる。
2. **出す前の検証はローカルで行う**(検証用の Fly アプリは作らない)。`pnpm verify` が通っていること。サーバー、画面、ゲームの進行に触れた変更は、ローカルでサーバーを起動し、`node scripts/verify-production-set.mjs http://localhost:3000` で 3 戦セットを完走させる。
3. **出し方**: `pnpm release`(`scripts/release.sh`)。`--allow-dirty` は、未コミットの変更が出荷と無関係だと確かめたときだけ使う。
4. **出した後の確認**: `gh run list --workflow deploy.yml --limit 1` が success、`curl --fail https://daifugo-together.fly.dev/health` が `{"status":"ok","db":"ok"}`、`fly logs --app daifugo-together --no-tail` で、出荷後の起動に `uncaught_exception`・`socket_internal_error`・`rule_registry_sync_failed` が新しく出ていないこと(出荷前の起動ログと比べる。出荷前から出ているものは今回の出荷の失敗とは扱わず、確認の窓口に同じ件の依頼があるかを確かめ、なければ出す)。ゲームの進行に触れた変更は、本番でも `verify-production-set.mjs` を実行する。
5. **確認に失敗したら**、`docs/runbooks/E13-production.md` の「ロールバック」で直前のイメージに戻し、dev-state の `STATUS.md` に記録して、確認の窓口に `human-task` を出す。
6. **時間帯の制限はない。** 深夜でもよい。
7. **出したら** dev-state の `STATUS.md` の「リリース状態」を、出した commit と CI・デプロイの run ID で更新する。

次の場合は出さない: 失敗している必要なテストや未解決の重要な問題がある。開発者が止めると言った。列や表を消すスキーマ変更を含む(イメージを戻しても DB は戻らないため。開発者に回す)。`factory:implement`(Codex による無人実装)は、従来どおり出荷しない。ルールの PR の出荷は、承認後の連鎖(`docs/factory/rule-pr-chain.md`)が行う。

デプロイ用の Fly トークンは、この Mac の launchd が週 1 回 `scripts/rotate-fly-deploy-token.mjs` で入れ替える。AI はトークンの値を読まない、表示しない、書き出さない。手順は `docs/runbooks/E13-production.md` にある。

## 文書を実態に合わせ続ける

AI が書いた文書(`docs/` の runbook・設計書・`status.md`・README、dev-state の `STATUS.md`)は、AI が実態に合わせて直し続ける。人が直すのを待たない。

- 作業で実態(手順、設定、構成、権限、出荷の状態)を変えたら、同じ commit で、それを書いている文書を直す。
- 作業中に古い記述を見つけたら、その場で直す。古い記述を根拠に作業しない。正はコード、設定(`.github/workflows/`、`fly.toml` など)、GitHub と Fly の実際の状態、git の履歴である。
- 直す前に `grep` で同じ事実を書いている箇所を探し、まとめて直す。
- 決定の記録(`docs/decision-log.md`)と、PRD の実装記録は履歴なので、過去の行は書き換えない。変わったら新しい行を足し、古い行に「置き換え(G-xxx)」と書く。

## ファイル名の言語

新規に作成するファイル・ディレクトリの名前には日本語を使わず、英語(ASCII)で命名する。ドキュメントの本文は日本語でよい。既存の日本語名ファイル(`docs/企画書.md` など)は、明示的な指示がない限りリネームしない。

## 開発者に判断や作業を求めるとき

開発者とチャットで話している session が、開発者に判断・承認・作業を求めるときは、`docs/review-inbox/decision-card-guide.md` の判断カードの形で書く。承認の依頼を出す定期タスクと、依頼の本文を作る工程は、いまは対象外で、`docs/review-inbox/README.md` と `runbook.md`(本文を要約せずにそのまま見せる)に従う。

- カードだけを読んで判断できるようにする。全文への link は付けるが、link があることを中身を省く理由にしない。
- 教訓・ルール・依頼・作業の ID や、工場の内部の言葉だけで済ませない。中身や名前で書く。
- 長さは内容で決める。行数の上限はない。判断に要る情報を過不足なく書く。
- Claude では、カードを書くのは Opus 以上の model にする。

## 実装フローのドキュメント

機能実装の進め方は `docs/implementation-guide.md`、独立レビューは `docs/review-guide.md` に従う。対象機能の PRD は `docs/specs/` にあり、現在の残件は `docs/status.md` で管理する。設計側セッションが PRD を書いて実装を依頼するときは `.claude/skills/feature-prd/` のスキルを使う。

## dev-state(プロジェクト状態管理)

このプロジェクトの状態は `/Users/qsona/dev-state/daifugo-together/` で管理する(全worktree共通。ディレクトリ名から推測せず、必ずこの絶対パスを使う)。

- セッションの区切り(まとまった作業の完了時)に `STATUS.md` を更新する: リリース状態 / 判断待ち(人間が考えること) / 進行中・浮いているブランチ / やらないと決めたこと / 再開するならここから。事実は git 等の証拠に基づき、不確実な点は「未確認」と明記する
- 作業の受け渡しは作業票 `plans/NNN-slug.md` で行う。作る・引き取る・終えるのは `scripts/work-status.mjs`(`add`・`claim`・`done`)で行い、手順は `docs/runbooks/resume-work.md` に従う。開発者に頼まれた作業を始めるときは、`work-status.mjs status` でその作業の作業票を探し、あれば `claim` してから着手する。頼まれていない作業票は、始められる状態でも引き取らない
- 次の作業は、始める前に作業票を作る: 複数の段階にまたがる作業、subagent に渡す作業、後回しにする作業。「あとで見せる」「〜が終わったら始める」と約束したときも作る
- 途中で終わるときは、変更を branch に commit し、作業票の「次の一手」を書き直して `release` する
- 確認の依頼の答えを処理し終えたら、`scripts/review-inbox.mjs settle` を実行する。続きが残るなら `work-status.mjs add --source <依頼の番号>` で作業票にする
- 止まっている作業を AI だけの判断で再開しない。再開するのは、開発者が大富豪判断アプリの「再開する」から送ったときか、チャットで頼んだときである
- 恒久的な仕様・PRD はこのリポジトリの `docs/` に書き、plans には参照だけを置く(dev-state=ワーキングメモリ、repo=長期記憶)
- dev-state 側の commit/push は自動同期に任せてよい。詳細規約は `/Users/qsona/dev-state/README.md`
