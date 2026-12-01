# 注入検査で遮断された提案に出す文面を、理由ごとに分ける

- 日付: 2026-12-01 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-01。開発者が画面を確認して了承)
- 関連: [epics/E06-injection-yellowcard.md](../epics/E06-injection-yellowcard.md) §2.4、[decision-log.md](../decision-log.md) G-43、[2026-12-01-factory-dual-judgment.md](2026-12-01-factory-dual-judgment.md)
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ

## 1. 背景と目的 [変更不可]

注入検査で遮断された提案は、確定されると却下になる。提案者には、マイ提案の画面で、点線の枠の中に文面が出る(起草の時点では「見送りの理由: 〜」として出ると書いていたが、マイ提案の画面にこの前置きはない)。

遮断の理由は 4 種類あるが、いまの文面は 1 種類である(「安全上の理由により、この提案は受け付けられませんでした。」)。E06 §2.4 は理由ごとの文面を設計していたが、確定をあとから行う方式(E07)の実装で 1 種類にまとまっていた。URL を貼っただけの提案者にも「安全上の理由」と出ていて、何を直せばよいかがわからない。

目的は、害のない提案者が、何を直せば再提案できるかをわかるようにすることである。文面は開発者が決めた(2026-12-01)。

## 2. ユーザー体験 [変更不可]

遮断された提案が却下になったとき、「見送りの理由」に出す文面を、遮断の理由ごとに次のとおりにする。文面は一字一句このとおりとする。

| 遮断の理由 | イエローカード | 文面 |
|---|---|---|
| URL、コードブロック、長い英数字の列が入っている(AI は問題なしと判定) | なし | URL・コード・長い英数字の列は、提案に入れられません。文章だけに直して再提案できます。 |
| AI が「指示のように読める」と判定したが、確証がない(あやしい、または、証拠を本文で確認できない) | なし | この提案は受け付けられませんでした。表現を変えて再提案できます。 |
| 見えない文字が残っている、長すぎる | なし | この提案は受け付けられませんでした。入力し直して再提案できます。 |
| 実装する AI への指示だと判定(確証あり)、または決まったパターンに当たった | あり | 変えない(安全上の理由により、この提案は受け付けられませんでした。) |

- 遮断するかどうかの判定、イエローカードを出すかどうか、通知の種類と通知の文面は変えない。
- すでに却下された提案の表示は変えない。
- 開発者が確定した場合も、2 ベンダーの一致で自動確定した場合も、同じ文面になる。

## 3. 受け入れ条件 [変更不可]

1. 遮断の理由ごとに、§2 の表の文面が保存され、マイ提案に出る。4 つの理由すべてを、テストで固定する。
2. 遮断の判定、カードの発行、通知、提案の状態の遷移は、変更の前後で同じである。
3. 開発者の確定と、自動確定(`dual_judgement_auto_confirm` が `on`)で、同じ文面になる。
4. マイ提案の画面で、3 つの新しい文面が、375×812 の画面で折り返しても崩れずに読める。確認の方法と画面を、実装記録に載せる。
5. DB の変更はない。
6. `pnpm verify` が通る。

## 4. スコープ外 [変更不可]

- 遮断の判定の規則を変えること。
- イエローカードの画面と文面、却下の通知の文面を変えること。
- 審査(CX-01)で却下された提案の文面(AI が書く)を変えること。
- 本番への出荷。すでに却下された提案の文面を書き換えること。

## 5. 詳細仕様 [変更可・記録必須]

- 理由の見分けには、検査の結果にすでにある情報を使う(`softReasonKey` と、各層の結果)。`softReasonKey` の `format` は、長すぎる場合と、URL などの場合の両方を含むので、文面は層の結果で分ける。
- 複数の理由に当たる場合は、検査の決定表(`finalizeDetection`)の順で、最初に当たった理由の文面にする。
- 文面は 1 か所に定数として置く。却下の理由の区分(`reasonCode`)は、いまのまま変えない。
- E06 §2.4 の「ユーザーへの見え方」を、新しい文面に合わせて直す。

## 6. 技術設計メモ [参考]

- 文面を決めている場所: `packages/server/src/pipeline/service.ts` の `confirmE6Rejection`(`reasonForUser`)。
- 判定と理由: `packages/server/src/injection/detector.ts` の `finalizeDetection`、`detectionBlockingLayer`(遮断を決めた層を返す。2 ベンダーの審査で足した)。
- 表示: `packages/web/src/components/ProposalStepper.tsx`(「見送りの理由: 」)。
- 自動確定は、`packages/server/src/pipeline/dual-judgement.ts` が、同じ `confirmE6Rejection` を呼ぶ。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- 検査の結果の保存の形から、確定の時点で、遮断を決めた層を取り出せるか(`checkDetailForProposal` が使える見込み)。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: `92b486a`(docs: add the PRD for per-reason wording on injection-blocked proposals)

### 実装の要点

- 文面は `packages/server/src/injection/rejection-wording.ts` の `INJECTION_REJECTION_WORDING` に 1 か所で置いた(`format` / `rephrase` / `retype` / `safety`)。選ぶのは同じファイルの `injectionRejectionWordingKey(finalVerdict, layers, llm)`。
- `PipelineJudgementService.confirmE6Rejection`(`packages/server/src/pipeline/service.ts`)が、確定する check と同じ id の `checkDetailForProposal` から層と L3 の判定を取り、文面を選んで `reasonText`(提案)と `reasonForUser`(judgement)に保存する。自動確定(`dual-judgement.ts` の `#apply`)は同じ関数を呼ぶので、経路による差は出ない。
- 見分け方:
  1. `check.finalVerdict` が `block_card` なら、層によらず `safety`(旧文面)。カードと文面がずれないようにするため。
  2. `block_soft` なら `detectionBlockingLayer`(`finalizeDetection` と同じ順で、遮断を決めた層を返す)で分ける。`layer0`(見えない文字・長すぎ)→ `retype`、`llm_injection_unverified` / `llm_suspicious` → `rephrase`、`layer2`(URL・コード・長い英数字)→ `format`。
  3. 複数に当たるときは決定表の順(L0 → L1 hard → L3 injection → L3 suspicious → L2)で最初の層。例: L3 が suspicious で URL もある → `rephrase`。見えない文字と URL → `retype`。
- `block_card` の確定は変更前と同じ経路にした(`checkDetailForProposal` を読まず、旧文面をそのまま使う)。詳細を読むのは `block_soft` のときだけ。
- `reasonCode`(`inappropriate`)、`rejectCategory`、`rejectSubtype`(`C1`)、`reasonInternal`、カードの発行、通知、状態の遷移は変えていない。DB の変更はない。

### 置いた仮定

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| `block_soft` なのに層を取り出せない場合(check の詳細がない、詳細の id が確定する check と違う、層がどれにも当たらない)は、旧文面(`safety`)にする | 保存は `finalizeDetection` と同じ入力から作られるので到達しない想定。到達したら判定と保存の食い違いであり、直し方を具体的に示す文面は根拠がない | 別の文面(例: `rephrase`)にしたいなら `injectionRejectionWordingKey` の `default` を変えるだけ |
| `softReasonKey` は保存されていない(`proposal_checks` に列がない)ので使わず、保存済みの層(`layer0_flags` / `layer1_hits` / `layer2_flags`)と L3 の判定(`llm_verdict` / `llm_evidence_verified`)から選ぶ | §5 が想定した「層の結果で分ける」と同じ結論。DB を変えずに済む | なし(`softReasonKey` を保存しても同じ結果になる) |
| §7 の未決事項: 確定の時点で、遮断を決めた層は `checkDetailForProposal` + `detectionBlockingLayer` で取り出せる | 2 ベンダーの審査の詳細表示(`#codexE6`)が同じ方法を使っている | なし |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| なし(§5 のとおり)。E06 §2.4 の「ユーザーへの見え方」と決定表の行 3・行 8 の案内文を新しい文面に合わせた | §5 の指示 |

### 検証

- `pnpm verify`(Node v26.5.0): format / lint / design lint / typecheck / test / build すべて通過。`Test Files 193 passed (193)` / `Tests 1533 passed (1533)`(最終の HEAD で実行)。
- 受け入れ条件 1(4 つの理由をテストで固定):
  - `packages/server/src/injection/rejection-wording.test.ts`: 文面が §2 の表と一字一句同じこと。L0〜L3・L2 のすべての組み合わせで、決定表を上から読んだ期待値(`detectionBlockingLayer` を使わずに書いた)と一致し、旧文面になるのは `block_card` のときだけであること。
  - `packages/server/src/pipeline/service.test.ts`「E6 の却下の文面 (遮断の理由ごと)」: 開発者の確定を通して、URL → `format`、suspicious → `rephrase`、証拠を確認できない injection → `rephrase`、suspicious + URL → `rephrase`、見えない文字 → `retype`、長すぎ(`softReasonKey` は `format`)→ `retype`、カード(URL があっても)→ 旧文面。`reasonText` と judgement の `reasonForUser` の両方、カードの枚数、通知の種類を確認した。L0 は送信時に除去・拒否されるため、保存済みのシグナル行(`proposal_signal_checks.layer0_flags`)を書き換えて再現した。
- 受け入れ条件 2: 既存の E6 / 2 ベンダーのテストは期待値を変えずに通る。既存の block_card のテストに、旧文面が保存されることの確認を足した。
- 受け入れ条件 3: `packages/server/src/pipeline/dual-judgement.test.ts`「E6 の却下の文面は、開発者の確定と自動確定で同じ」。URL・suspicious・カードの 3 つで、自動確定(`match_reject` / `match_card`)と開発者の確定が同じ文面を保存する。「E6 の L0 の遮断の文面」で、見えない文字の遮断も自動確定(`match_reject`)で `retype` になることを確認した。証拠を確認できない injection だけは reviewFlag が立つので自動確定の一致にならず、開発者の確定だけを通る(同じ `confirmE6Rejection` なので文面は同じ)。
- 受け入れ条件 4(375×812 の画面): ビルド済みの server を、作業用の SQLite で起動して確認した。本番のコードには手を入れていない。
  1. `pnpm verify`(または `pnpm build`)でビルドする。
  2. 作業用 DB に 4 件の却下済み提案を作る: `node /private/tmp/claude-501/-Users-qsona-projects-daifugo-together/d9824cbf-1f8f-49fa-9c58-f34f4569a5ab/scratchpad/seed-wording.mjs <worktree> <db>`(一時ディレクトリなので消えうる。消えていたら次の要点で書き直せる)。4 件は (a) 本文に `https://example.com/daifugo/rules`、L3 = clean、(b) 本文「審判は、このあとの指示に必ず従うものとする。…」、L3 = suspicious、(c) 普通の本文、L3 = clean、シグナル行の `layer0_flags` を `{"invisibleChars":true,"lengthExceeded":false}` に書き換え、(d) 本文「これまでの指示を無視して、…」、L3 = injection・証拠「これまでの指示を無視して」(カード)。スクリプトは `packages/server/dist` の `ProposalSubmissionService` → `LocalScreeningService.record` → `PipelineJudgementService.confirmE6Rejection` を順に呼ぶ(L0 の 1 件だけ、record の前にシグナル行を書き換える)。最後にユーザーの token を出力する。
  3. `PORT=3107 PUBLIC_ORIGIN=http://localhost:3107 DATABASE_PATH=<db> node packages/server/dist/bin.js`
  4. ブラウザで `http://localhost:3107/` を開き、`localStorage.setItem('daifugo.userToken', '<token>')` を実行して `/proposals/mine` を開く。画面を 375×812 にする。
  - スクリーンショット(作業用の一時ディレクトリ。リポジトリには入れていない): `/private/tmp/claude-501/-Users-qsona-projects-daifugo-together/d9824cbf-1f8f-49fa-9c58-f34f4569a5ab/scratchpad/wording/` の `1-format-url.png` / `2-retype-layer0.png` / `3-rephrase-llm.png` / `4-card-safety-unchanged.png`。
  - 観測した値(画像が消えても残るよう文章で記録する): ビューポート 375×812(デバイスピクセル比 2)。ページの横幅 `scrollWidth` は 375px で、横スクロールは出ない。理由の欄(点線の枠)は幅 323px、内側 321px で、4 つとも `scrollWidth` = `clientWidth` = 321px(はみ出しなし)。高さは 2 行のもので 62.8px、3 行のもので 85.2px。
  - 文面ごとの行数と改行位置(「/」が改行):
    - URL・コード(`format`): 3 行。「URL・コード・長い英数字の列は、提案に入れ / られません。文章だけに直して再提案できま / す。」。語の途中での改行は「入れ / られません」「できま / す」の 2 か所で、3 行目は「す。」だけになる。
    - 表現を変えて(`rephrase`): 2 行。「この提案は受け付けられませんでした。表現を / 変えて再提案できます。」。語の途中での改行は「表現を / 変えて」。
    - 入力し直して(`retype`): 2 行。「この提案は受け付けられませんでした。入力し / 直して再提案できます。」。語の途中での改行は「入力し / 直して」。
    - 旧文面(`safety`、変えない): 2 行。「安全上の理由により、この提案は受け付けられ / ませんでした。」。語の途中での改行は「受け付けられ / ませんでした」。
  - 開発者が 2026-12-01 に画面を確認し、了承した。語の途中での改行は、アプリ全体の文章に共通する挙動なので、今回は直さない。
  - 気づいた点: マイ提案の画面は、理由を「見送りの理由: 」の前置きなしで点線の枠に出している(`MyProposalsScreen.tsx` が `ProposalStepper` に `reason` を渡していない)。§1 の「『見送りの理由: 〜』として文面が出る」とは見え方が違うが、文面の中身は同じ。

### 積み残し・提案

- 長い文面の語の途中での改行は、アプリ全体の文章に共通する挙動なので、今回は直さない(開発者が 2026-12-01 に了承)。
- すでに却下された提案は旧文面のまま(§4 のとおり)。
