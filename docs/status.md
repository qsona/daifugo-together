# 現在地(status)

進行中の実装・外部ゲート・人間判断待ち・小粒の残件だけを持つ薄いファイルです。**完了した項目は行ごと消します**(履歴として残しません)。
詳細な経緯は各 PRD の実装記録と [archive/](archive/) を参照してください。

## 進行中

- **不具合修正: 効果の却下が、記録されずにルールを止める** — [PRD](specs/2026-12-01-silent-rule-disable-fix.md)。完了し、main に入った(2026-12-02)。Q-ボンバー(r0017)の修正は保守 PR #52(開発者がマージ)、エンジンの下見の不具合とシミュレーションの不変条件の誤検出は、そのあとで取り込んだ。全ルール共存のシミュレーションは、違反 0、途中で止まるルールなし。本番には 2026-12-02 の出荷(`5ef9a9d`)で出た。出荷したあとの 1 日は、`invalid_effect` の事象の数を見る。積み残し: 保守の差分ガードが、文言を変えない修正でも 4 ファイルすべての変更を求める点、ルールの区分の実測の記録が修正前の挙動に基づく点
- **エンジン拡張: ほかのルールの効果への割り込み(スペード返しのための拡張)** — [PRD](specs/2026-12-01-reaction-window-extension.md)(起草中)。開発者が提案の仕様をレビューして、進めると決めた(2026-12-01)。**後回し(2026-12-01 開発者)**: 工場を一周させることを先にする。着手するときは、2 パス + 中間レビュー。割り込みの画面は、main に入れる前に開発者が見る
- **工場(software factory)の実装** — 設計は [software-factory-design.md](software-factory-design.md) と [software-factory-elements.md](software-factory-elements.md)(2026-12-01 に大筋で了承。細部は進めながら調整)。実装は Claude Opus 5.5 の実装エージェントが worktree で行い、設計の相談と取り込みは設計側のセッションが行う。新しい挙動は、設定が「切」の状態で main に入れる(main は、ルールの PR のマージで本番に出るため)。利用者に見える画面と文言は、開発者のレビューを通してから出す。
  - **いまの最優先(2026-12-01 開発者): 工場を一周させる。** 確認用の提案 3 件(救急車、砂嵐、5 飛び)を、開発者のアカウントから本番に入れた(審査待ち)。この 3 件が、提案 → 2 つの AI の審査 → 実装 → PR → レビューと承認の依頼 → マージ → 公開、と人の操作なしで進むことを確かめる。最初の一周は、Mac の上の定期タスク(Claude アプリと Codex アプリ)で回す。足りない部品: Claude の側の審査の実行、無人で完走する実装の手順、PR のレビューと承認パケット、承認後の連鎖
  - **本番への出荷は再開した(2026-12-02)。** Fly のデプロイ用トークンを開発者が入れ替え、main `5ef9a9d` を release に出してデプロイした(開発者の了承)。本番には、Q-ボンバーの修正、エンジンと検査の修正、審査の工程、PR の承認と連鎖が入った。定期タスクを 2 つ登録した(審査の工程、PR の承認と連鎖。後者は出荷と公開を止めてある)。最初の実行で、確認用の 1 件(救急車)とスペード返しが照合まで進んで確認の窓口に入った。砂嵐は Claude の側の出力が検査に通らず(`invalid-output`)、次の実行に回った。連鎖は、2026-08 から `pr_open` のまま残っていたジョブ 4 件(16、20、26、27)を拾い、3 件を知らせ、PR #34(号砲)の承認の依頼を出した
  - **AI レビューの指摘を、開発者に届く前に実装に戻す(2026-12-03 開発者が了承)** — [PRD](specs/2026-12-03-factory-ai-review-fix-loop.md)(実装待ち)。AI レビューを PR を開く前に移し、重い指摘は実装(Codex)に戻す。開発者に届くのは、残った指摘と、残った理由だけにする。実装では直せない指摘は、「拡張を先にやるか」の別の依頼にする。設定(`FACTORY_IMPLEMENT_REVIEW`)が「切」の状態で main に入れる。依頼先: 未着手(dev-state の `plans/002-factory-ai-review-fix-loop.md` が `ready`。工場の実装を進めている session が引き取る)。レビュー種別: 完了レビューのみ(再レビューが要る前提)。[Codex の読み取りを絞る](specs/2026-12-03-factory-codex-read-restriction.md) と同じ `factory-implement.ts` を変えるので、そのあとに着手する。裁定は [decision-log.md](decision-log.md) G-112
  - 第 4 弾(工場を一周させるための工程): [審査の工程を無人で回す](specs/2026-12-02-factory-judge-station.md)(完了し、main に入った。`factory:judge` が 2 つの AI の審査を実行して、照合の済んだ提案を確認の窓口に出す。2026-12-31 からは、開発者の決定で当面 Claude だけが審査し、確定待ちの判定ごとに確認の依頼を出す(Codex は呼ばない、G-121)。`factory:confirm` が、開発者の答えで確定する。ターミナルの `claude` へのログインは 2026-12-02 に済み、確認用の文章 1 件で、実際の `claude -p` が道具 0 個で動き、出力が検査を通ることを確かめた。2026-12-02 に本番で動かし、定期タスク `daifugo-factory-judge` を登録した)、[ルールの PR の承認パケットと、承認後の連鎖](specs/2026-12-02-factory-rule-pr-approval-chain.md)(完了し、main に入った。`factory:packets` が PR の判断の材料を確認の窓口に出し、`factory:merge` が開発者の答えでマージし、`factory:advance` がマージの記録・出荷・公開を進める。2026-12-02 に本番で、記録と依頼の工程を動かした(出荷と公開は止めた状態)。定期タスク `daifugo-factory-chain` は、2026-12-03 に開発者の指示で `--skip-deploy --skip-enable` を外した(G-106)。確認の窓口で `merge` と答えると、マージ、出荷、公開まで無人で進む。マージ、出荷、公開の工程は、本物ではまだ動かしていない。積み残し: ルールの区分をパケットに載せる作業と、定期タスク専用のチェックアウト。手順書は [factory/rule-pr-chain.md](factory/rule-pr-chain.md))。ルールの実装を無人にする方法は、開発者が `codex exec` に決めた(2026-12-02、G-96)。[ルールの実装を無人で行う](specs/2026-12-02-factory-implementation-station.md) は、コードが完了し、main に入った(`factory:implement` が、`queued` のジョブを引き取り、通信を持たない `codex exec` に `rule.ts` とテストを書かせ、sandbox の中で検収して PR を開く。止まったときは確認の窓口に依頼を出し、`factory:implement-resolve` が開発者の答えを実行する。手順書は [factory/implementation-station.md](factory/implementation-station.md))。**定期タスクは、まだ登録していない。** 2026-12-03 に、開発者が認証を「ChatGPT のログインのまま」と決め(G-105)、設計側が実際の `codex` 0.146.0 で確かめた。通ったもの: 認証、通信が止まること、Web 検索の道具がないこと(対照つき)、作業ディレクトリの外に書けないこと。見つかった問題: 起動ごとの確かめの引数がこの版で受け付けられないこと、Codex の sandbox がホームの下(主の `.env.local`、`~/.ssh`、Codex のログイン)を読めること。[Codex の sandbox の読み取りを絞る](specs/2026-12-03-factory-codex-read-restriction.md) を実装し、実際の `codex` で確かめ直してから登録する(G-107・G-108)。積み残し: 検収の step をまたぐ干渉(CI が後ろ盾)、数に入らない失敗の知らせ、PR の検査が落ちたときの無人の直し。確認用の 3 件は、2026-12-03 に開発者が承認し、実装のジョブ(`queued`)になった。革命返しは却下で確定、ジョブ 16・26(PR #30・#42)は閉じ、エクゾディアはエンジンの語彙の拡張の設計に入った(G-109〜G-111)。**注意: 主のチェックアウトの `packages/` にコミットしていない変更があるあいだ、`factory:*` の定期タスクは `checkout-not-clean` で止まる**(定期タスク専用のチェックアウトがまだないため)。裁定は [decision-log.md](decision-log.md) G-78〜G-111
  - 第 1 弾: [2 ベンダーの審査の記録と照合](specs/2026-12-01-factory-dual-judgment.md) は完了し、main に入った(自動確定と「再審査に戻す」は、どちらも設定が「切」)。小粒の積み残し: 戻したあとの統計の数え漏れ、実装記録の API 一覧に `amend-spec` の記載漏れ、遮断を決めた層の表示と判定の一致を縛る総当たりのテスト。開発者が決めることは [decision-log.md](decision-log.md) G-42〜G-44
  - 第 3 弾: [開発者への確認を push 型にする(承認の窓口)](specs/2026-12-01-factory-review-inbox.md) は完了し、main に入った。Claude アプリの定期タスク(30 分ごと)が、未処理の確認の依頼(dev-state の `inbox/`)を開発者に見せる。手順は [review-inbox/](review-inbox/)。未確認: 定期タスクの中での実際の動き(許可の確認、通知、画像の表示)。裁定は [decision-log.md](decision-log.md) G-71〜G-77
  - 第 3 弾: [開発者の指摘をためる(教訓の台帳と `/rule-feedback`)](specs/2026-12-01-factory-lessons-ledger.md) は完了し、main に入った。指摘を受け取って台帳(`docs/lessons/`)に残すところまで。守らせる部分は、あとの PRD。過去の PR にある開発者の指摘の候補 6 件は、承認の窓口で 1 件ずつ確認する。裁定は [decision-log.md](decision-log.md) G-66〜G-70
  - 第 2 弾: [信号の読み取り、トークンの権限分離、自動無効化の通知](specs/2026-12-01-factory-signals-and-token-scopes.md) は完了し、main に入った(追加の環境変数を設定するまで、挙動は変わらない)。積み残し: 信号の集計の索引と SQL 化、本文を抜いた照合の一覧。裁定は [decision-log.md](decision-log.md) G-52〜G-59
  - 第 1 弾: [ルールの区分の機械判定と、2 つずつのシミュレーション](specs/2026-12-01-factory-rule-classification.md) は完了し、main に入った(道具だけ。マージの可否にはまだ使っていない)。小粒の積み残し: コードの文字列から語彙を拾う処理の穴、対象ではないルールの無効化を別の種類に分ける、main の版を読み込む経路のテスト、`--out` の相対パスと build の前置き。裁定は [decision-log.md](decision-log.md) G-45〜G-51
- **CX-02 job 27「2択クイズ」** — rule PR #41 の `diff-guard` / `quality` / `rule-tests` は成功したが、
  `simulation` が20分上限でcancelされた。原因は `SimulationApi` が二択クイズの200ms tickを
  MCTS内で逐次再生していたこと。phase境界へのfast-forwardをroot `main`で実装・検証中で、
  mainのdeploy後にjob 27を行政的rebuildして同じrule実装を再submitする。
- **通知設定画面 × 認証の残件 J9-4 / J9-5 / J9-7(+ J9-3)** — 端末の通知状態を読まない / 購読・解除がブラウザとサーバーでずれる / OS 拒否後の回復導線なし / 失敗文言が 1 種。着手前に発注書 §5 の不変条件(user activation の維持、ガードのない入口を足すと J9-2 が再発)を読むこと。出典: [archive/workorders/2026-08-02-auth-account-ui-5-push-crossing-followup.md](archive/workorders/2026-08-02-auth-account-ui-5-push-crossing-followup.md)
- **TU-03 の観察テスト(E14 §4)** — 実装側は完了、開発者による観察テストの実施記録なし。E14-P3-2(AI 間合い 3000〜4500ms)の値確定がこれ待ち。出典: [epics/E14-tutorial.md](epics/E14-tutorial.md) §4
- **CX-01 の実 app-server 評価(評価セット 23 件)** — 評価 CLI と Fake テストは完成。実モデルでの評価セット完走の記録がない(稼働実績は代替にならない)。P12「強化Jバック」の単独評価は2026-08-31に一致確認済み。出典: [archive/impl-progress.md](archive/impl-progress.md)「E7 CX-01」節
- **CX-02 の初回実ジョブ(scaffold 後に停止)の始末** — 以後のパイプラインは健全に一周している。当該 attempt が resume 済みか打ち切りかは本番 SQLite の `pipeline_jobs` を見ないと判らない。出典: [product-backlog.md](product-backlog.md) CX-02
- **`/about`(プライバシー・保存データの説明)が未実装** — サーバーに `about` ルートなし。Google Console が Privacy policy URL を必須にしている場合のみ必須へ昇格。出典: [release-checklist-2026-08-02.md](release-checklist-2026-08-02.md) §0 #9
- **本番への出荷は AI が行う(2026-12-03、G-113〜G-115)** — 条件は `AGENTS.md`「本番への出荷」。検証環境はローカル、時間帯の制限なし。デプロイ用の Fly トークンは、開発者の Mac の launchd(`com.qsona.daifugo-fly-token-rotation`)が週 1 回確かめ、期限まで 60 日を切ったら入れ替える(2026-12-03 に登録し、1 回入れ替えた)。2026-12-03 に AI が初めて出荷した(`d7d20c4`、deploy run `47100144178`)。新トークンで Actions のデプロイが通ることも、これで確かめた。Claude Code の auto mode が `pnpm release` を止める件は、開発者が主のチェックアウトの `.claude/settings.local.json` に許可を足して解消した(worktree には効かない。runbook の「出荷(CD)の仕組み」)。手順は [runbooks/E13-production.md](runbooks/E13-production.md)
- **SQLite バックアップの定期化(優先度低)** — スクリプトと runbook は揃い、リリース前後は実行済み。`schedule:` トリガのワークフローが 0 件で自動化されていない。出典: [decision-log.md](decision-log.md) C-9 / [runbooks/production-backup.md](runbooks/production-backup.md)

## 外部ゲート・受入待ち

- **工場: 開発者にしかできない準備(2026-12-01)** — どれも、工場を実際に動かす前に要る。コードの実装は、これらを待たずに進める。
  - 試行 1: Codex アプリの定期実行で、`$implement-rule` が許可待ちで止まらずに完走するか。PC を開いたときに、未実行分が実行されるか
  - 試行 2: Claude のクラウド実行で、Node 26 と `pnpm verify` が動くか。非公開リポジトリとコミットステータスに書けるか
  - GitHub Actions 用の認証(権限を絞った個人用トークンか GitHub App)。既定のトークンでは、後続のワークフローが起動しない
  - 権限を絞ったトークン 2 つ(判定の記録用、読み取り用)と、自動無効化の通知先を、本番サーバーの秘密として設定する。手順と注意は [runbooks/production-alerting.md](runbooks/production-alerting.md)。設定を誤るとサーバーが起動しないので、直後に `/health` を確かめる
  - 判定の記録用のトークンを、Claude のクラウド実行の「ネットワークの秘密」に登録する(全権限のトークンは渡さない)
- **E16/E17 の実 Push 受入(デスクトップ / iOS)** — VAPID 本番設定(WP-T2)は完了。実 Push・夜間抑止・ログアウト解除の受入記録が runbook 指定先にない。出典: [runbooks/E16-E17-notifications.md](runbooks/E16-E17-notifications.md) §7 / [epics/E17-web-push.md](epics/E17-web-push.md) §7
- **E15 の実 Google 通し受入** — 本番 OAuth は稼働しているが、実セット完走後の登録導線・最終文言を一つずつ確認した記録がない。出典: [runbooks/E15-google-oauth.md](runbooks/E15-google-oauth.md) §7 / [production-e2e-test-plan-2026-08-02.md](production-e2e-test-plan-2026-08-02.md)
- **⚠ 上 2 件の前提: runbook の文言が G-26 改称前のまま** — [runbooks/E15-google-oauth.md](runbooks/E15-google-oauth.md) 内の旧語彙(「Googleでつなぐ」語族)全箇所と [runbooks/E16-E17-notifications.md](runbooks/E16-E17-notifications.md) L58。実装は「Googleでログイン」。**受入は「最終文言の確認」を含むため、runbook を先に直さないと実行できない**
- **CX-04 の revert リハーサル** — 即時 disable → 復帰 → 恒久 revert PR → CD → 起動時同期の一周が未実施(revert ブランチ・PR の痕跡なし)。出典: [runbooks/E07-rule-rollback.md](runbooks/E07-rule-rollback.md)
- **CX-04 の開発者通知経路** — 実装は済んだ(ルールが例外で自動的に無効になると、Discord に通知する。[specs/2026-12-01-factory-signals-and-token-scopes.md](specs/2026-12-01-factory-signals-and-token-scopes.md))。本番で通知先(`RULE_ALERT_DISCORD_WEBHOOK_URL`)を設定するまでは、これまでどおり診断ログだけである。設定は開発者が行う。手順: [runbooks/production-alerting.md](runbooks/production-alerting.md)
- **実機のノッチ / セーフエリア確認** — ブラウザでは `env(safe-area-inset-*)` が 0 になるため実機必須。本番 URL 公開後は実施可能。出典: [epics/E04-design.md](epics/E04-design.md) §(d) / [release-checklist-2026-08-02.md](release-checklist-2026-08-02.md) §0 #11

## 人間判断待ち

- **止まった作業を見つけて再開できるようにする設計の了承**(2027-01-01) — 次の担当がいない作業を「止まっている」とアプリに出し、「再開する」ボタンから新しいセッションで続ける。実装は了承のあと。出典: [specs/2027-01-01-resumable-work-design.md](specs/2027-01-01-resumable-work-design.md)
- **低評価の割合によるルールの淘汰の扱い(プロダクトの議論)** — 既存の機能として本番で動いている(`elimination_*` の設定。これまでに外れたルールはない)。工場の設計には入れないと決まった(2026-12-01)。残すか、止めるか、別の形にするかは未決。出典: [software-factory-elements.md](software-factory-elements.md) 要素 7
- **2026-09-09 から確定を待っている提案 1 件** — AI の判定は要確認で、エンジン拡張が要る。開発者の確定待ち
- **決定台帳の未決・保留項目** — [decision-log.md](decision-log.md) の未決(B-2 / B-4 / B-5 / B-7 / C-11 / D-1〜D-5)と保留(B-6 / B-12 / C-8 / C-9 / C-12 / C-13)を参照。**台帳が正で、ここでは二重管理しない**。うち D-1〜D-3 は設計初期値のまま実装済みで正式承認待ち、B-7 は TS-03 実測で較正済みだが台帳が未更新
- **Epic 間連絡(decision-log E 節)の「未反映」15 件** — 大半は台帳側で追跡する。個別に注意が要るのは **E-14(ルール名 12 文字 vs C-3 の 40 文字。実装は 40 文字で確定済みで、裁定記録がないまま実装が先行)** と **E-13(DS-02 受け入れ条件 2 の最終クローズ。E1/E3 は完了済みなので逸脱チェック手順の再適用が宙に浮いている)**、**E-16(`playerRetired` の席バッジ・告知の設計)**
- **E4「詰まっている点」の残り 2 件** — 7 = 上記 E-13 と同一、11 = 実機のノッチ確認(外部ゲート節と同一項目)
- **AI 席の表示名プール差替え — 実施か受容かの裁定** — E4 のトーン確定(A-5、2026-07-26)が差替えのトリガーだったが、`reducer.ts` は今も `AIプレイヤーA/B…` のハードコード。以後の設計・実装文書は機械名を正として扱っており実質受容の公算が高いが、裁定記録がない。出典: [archive/impl-progress.md](archive/impl-progress.md) E3 の仮定・次工程表 / [epics/E03-multiplayer.md](epics/E03-multiplayer.md) §3.2
- **G-26 備考: 「サインアウト」を「ログアウト」に改めるか** — 未決。出典: [decision-log.md](decision-log.md) G-26
- **OP-01 の受け入れ条件改訂の正式化** — コードは非強制の読み取り専用なので裁定後の手戻りはない。D-5 と対。出典: [archive/impl-progress.md](archive/impl-progress.md)「E10 OP-01」節
- **E11 の `disabled` 表示** — E11 §3.2(g) が未決のまま、仮定 E11-P1-2 で図鑑・summary から除外中。台帳に項目がない
- **未裁定の仮定(E1・E2)** — E1 の仮定表の残り 5 行(`turnCount>1000`・KV クォータ、B-4 の追記ポート、draining 挙動、空 field への `moveCards` 棄却、`field.current` の discard 移送)と E2 の仮定表 5 行。B-2 / B-4 の未決に紐づく。出典: [archive/impl-progress.md](archive/impl-progress.md) E1・E2 の仮定表
- **未裁定の仮定(E7 パイプライン)** — CX04-P2-1(閾値 24 時間内 3 distinct set)・P2-3(起動時 revert 同期の根拠)、CX05-P1-1 / P1-3 / P1-4、CX06-P1-1 / P1-4(実装で決着済みだが裁定行がない)。いずれも実装は稼働中
- **AI02-P1-2(権威状態の worker 複製)は「暫定採用」のまま** — KV に公開/秘匿区分が入るまで置き換え待ち。出典: [archive/impl-progress.md](archive/impl-progress.md) AI-02 節
- **DS-02 の未裁定の仮定 12 / 13 / 14 / 16 / 18** — トークン検査の対象範囲、`c-input` の color-mix 置換、13/10/9px の非トークン化、カード選択表現、コンテンツ幅 480px。13・14 はカタログ側の修正提案が未処理(小粒の残件と対)
- **設計書の不整合(未更新のまま積まれている)** — E01 の 54 枚記述・BR-11 の旧記述と順位点 4-3-2-1(実装は 5-3-2-1・4 人固定)、`createSimulationApi` の読み替え、E02 §3.1(d)/§4.4/§6-5 の旧 worker 記述、E04 §2.1.1 / §1.3、E12 §4.1 の Node.js LTS 表記(実装・CI は Node 26 系)、`design-system.html` §5-4 のフォーカスリング規約違反

## 小粒の残件

- 匿名おためし提案枠の **375×812 実画面確認**(ローカル遮断で未実施。本番では確認可能。当該画面は稼働中)
- Push オプトイン簡素化の **実画面確認**(同上)
- `design-system.html` に残るカタログ側の規約違反・非トークン値(DS-02 仮定 13・14。実装側は修正済み)
- **Drizzle の `skipLibCheck` 解除** — 上流(Drizzle の `.d.ts` × TypeScript)の不整合が解けたら解除。依存を上げるたびに再評価する申し送り
