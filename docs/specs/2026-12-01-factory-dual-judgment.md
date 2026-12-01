# 工場: 2 ベンダーの審査の記録と照合

- 日付: 2026-12-01 / 状態: 完了(完了レビュー PASS / APPROVED、2026-12-01。自動確定と「再審査に戻す」は、どちらも設定が「切」)
- 関連: [software-factory-elements.md](../software-factory-elements.md) 要素 1・要素 2、[software-factory-design.md](../software-factory-design.md) §6.1、[2026-08-11-judge-extension-flow-design.md](2026-08-11-judge-extension-flow-design.md)、[decision-log.md](../decision-log.md) G-9
- 依頼先: Claude Opus 5.5 の実装エージェント / レビュー: 完了レビューのみ

## 1. 背景と目的 [変更不可]

ルール提案の審査は、いま Codex が 1 回判定し、開発者が CLI で確定している。工場では、Codex と Claude の両方がすべての提案を判定し、2 つの判定が一致したら自動で確定する。ずれたら、最初は開発者が確定する(開発者の決定、2026-12-01)。

この PRD は、その土台をサーバーとパイプラインの CLI に作る。判定を出す側(Codex の定期実行、Claude のクラウド実行)は対象にしない。

目的は 3 つある。

1. 1 つの提案に、判定した側ごとの判定を残せるようにする。
2. 2 つの判定が揃ったら、サーバーが一致かずれかを決める。記録した側の申告では決めない。
3. 一致したときの自動確定は、設定で切り替えられるようにする。**初期値は「切」**(影運転)とする。「切」のあいだ、サーバーは確定の案を出すだけで、確定は現行どおり開発者が行う。

## 2. ユーザー体験 [変更不可]

- 利用者(提案者)に見える挙動は、この PRD では変えない。画面、文言、通知の種類と文面は変えない。
- 開発者は、現行の確定の操作(`confirm` / `review`)を、これまでどおり使える。2026-09-09 から確定を待っている提案も、これまでどおり確定できる。
- 開発者は、ずれた提案について、2 つの判定と理由を並べて見られる。見る場所は CLI でよい。

## 3. 受け入れ条件 [変更不可]

1. 1 つの提案に、判定した側を区別して判定を記録できる。同じ側が同じプロンプトの版で記録し直しても、結果は壊れない(何度実行しても同じ状態になる)。
2. 2 つの側の判定が揃ったとき、サーバーが一致かずれかを判定して記録する。
3. 自動確定の設定が「切」のとき、サーバーは提案の状態を変えない。確定の案(一致して通す / 一致して却下 / ずれ)を読める。
4. 自動確定の設定が「入」のとき、一致した提案は、開発者が確定したときと同じ状態と通知になる。ずれた提案は、開発者が確定するまで状態が変わらない。
5. 片方の判定しかない提案は、設定にかかわらず自動では確定しない。
6. 既存の確定の操作と、版の繰り上げによる再判定(`2026-08-11-judge-extension-flow-design.md`)は、これまでどおり動く。既存のテストは、仕様を緩めずに通る。
7. DB の変更は、追加だけである(列や表の削除、既存の列の意味の変更をしない)。古い版のサーバーに戻しても、DB は壊れない。
8. `pnpm verify` が通る。

## 4. スコープ外 [変更不可]

- 判定を出す側の実行(Codex アプリの定期実行、Claude のクラウド実行、そのための skill や手順書)。
- 提案の合流、順番待ちの表示、送信の上限(要素 1)。利用者に見える変更なので、別の PRD で扱う。
- 上位モデルによる裁定、カードへの異議の自動審査(あとの段階の案)。
- 利用者に見える画面、文言、通知の変更。
- 本番への出荷、本番データの変更、本番の設定の変更。

## 5. 詳細仕様 [変更可・記録必須]

要素 2 の「判定の組み合わせと、確定のしかた」を出発点にする。細部は確定ではない。よりよい案があれば変えて、実装記録に残す。

- **判定した側の区別。** 少なくとも `codex` と `claude` を区別する。モデル名とプロンプトの版も残す。
- **一致の定義(初期)。** 次の 4 点がすべて同じなら一致とする。通すか却下か。却下の区分。イエローカードの有無。エンジン拡張が要るかどうか。どちらかが要確認(`needs_review`)なら、ずれとする。
- **一致したときの確定の内容。**
  - 両方が通す: 実装待ちに入れる。実装に使う SPEC は Codex のものとする。
  - 両方が同じ区分で却下: 却下を確定し、既存の通知を出す。
  - 両方が「遮断 + カード」: 却下とカードを確定する。
  - 両方が「エンジン拡張が要る」: 提案は審査待ちのまま待つ。確定はしない(既存の拡張前提の流れに乗せる)。
- **ずれたとき。** 状態は変えない。2 つの判定と理由を、開発者が読める形で返す。カードは、開発者が確定するまで出さない。
- **設定。** 自動確定の「入 / 切」は、再デプロイなしで切り替えられる場所に置く(既存の `settings` の仕組みが候補)。初期値は「切」。
- **記録。** 一致かずれかの判定結果と、その時刻を残す。あとで「ずれた割合」と「開発者がどう確定したか」を数えられるようにする(影運転の評価と、あとの段階の裁定の検討に使う)。
- **再審査に戻す操作。** 確定した却下を審査待ちに戻す操作を足す。いまは本番の DB を直接直すしかない。操作できるのはパイプラインの権限だけとし、戻した理由を残す。利用者への通知は出さない。
- **片方の判定が古い版のとき。** プロンプトの版が上がって片方だけが再判定された場合、古い版の判定とは照合しない。

## 6. 技術設計メモ [参考]

- 審査の流れ: `packages/pipeline/src/judge-flow.ts`、`judge-run.ts`、`judge.ts`。確定: `confirm.ts`、`confirmation.ts`、`review.ts`、`review-cli.ts`。
- サーバー側: `packages/server/src/pipeline/`、`packages/server/src/proposal/`、`packages/server/src/injection/`。
- 設定: `packages/server/src/evaluation/repository.ts` の `settings`(`ops.ts` の `settings set`)。
- Claude の側の判定は、Codex と同じプロンプトと基準表を使う想定である。記録の API は、判定した側を引数で受ける形が自然だと考えている。
- 既存の判定の記録が「提案 1 件につき最新 1 件」の形なら、表を足すほうが、列の意味を変えるより安全である。

## 7. 未決事項(実装時に仮定を置いたら実装記録へ)

- 既存の判定の記録に、判定した側の情報がない。既存の行を `codex` とみなしてよいか(そうみなす想定)。
- 「エンジン拡張が要る」を、いまの判定の出力のどの項目で表すか。
- 一致したときに Claude の SPEC をどこに残すか(承認パケットが、Codex の SPEC との違いを見せるのに使う)。

## 8. 実装記録(実装担当が記入)

- 着手時点のコミット: a1c1a9e04a1641b70c23bc22a7cf10b7cadab848(`a1c1a9e docs: add the first two factory PRDs and register the work in status`)

### 実装の概要

- **記録の分け方。** Codex の判定は既存の `proposal_checks`(E6)と `judgements`(`decided_by='ai'`、CX-01)から読む。Claude の判定は新しい表 `side_judgements` に記録する。Claude の行を `judgements` に入れると、`latestAiJudgement` を使う既存の確定・再判定・重複判定がすべて Claude の行を拾ってしまい、古い版のサーバーに戻したときも同じことが起きるため。
- **照合。** サーバーが両側の記録から「通す / 却下(区分) / カード / 拡張 / 要確認」を取り出して比べ、`judgement_reconciliations` に 1 行残す(同じ組は何度照合しても 1 行)。照合は次の 3 か所で走る: Claude の記録の直後、Codex の `/check` の記録の直後、Codex の `record_ai` の直後。
- **自動確定。** 設定 `dual_judgement_auto_confirm` が `on` のときだけ行う。確定は開発者の確定と同じメソッド(`approveSpec` / `confirmCxRejection` / `confirmE6Rejection`)を、Codex の記録を元に、actor `factory:dual-judgement` で呼ぶ。状態・通知・カードの扱いは開発者の確定と同じになる。
- **再審査に戻す。** `proposal_reopenings` に「戻した時点の判定 id」を記録し、それ以前の判定を過去のものとして扱う(行は消さない)。提案は `rejected` から `screening` に戻り、両側の再判定を待つ。**設定 `proposal_reopen_enabled` が「入」のときだけ動く。初期値は「切」で、切のあいだは `409 reopen_disabled` を返し、状態を一切変えない。開発者が見え方を決めるまで「入」にしない**(設計側の判断、完了レビューのあと)。
- **E05 の状態モデルからの逸脱。** E05 は `rejected` を最終終端と定め、そこからの遷移はないとしている(E05 §遷移表)。再審査に戻す操作は `rejected → screening` を足すので、E05 からの逸脱である。汎用の `transitionProposal` の許可表には足さず、専用の `reopenRejected` だけがこの遷移を行う。E05 の本文は変えていない。**E05 への反映は、設計側が decision-log とあわせて行う。**
- **照合の失敗。** 照合と自動確定は、既存の入口(`/check`、`record_ai`)の直後にも走る。例外が出ても既存の記録の応答は成功のまま返す。自動確定の例外は照合の行の `apply_error`(`conflict:exception:...`)に残し、照合そのものの例外は `{status:"error"}` を返す。どちらもサーバーのログ(`dual_judgement_reconcile_failed`)に出す。
- **自動確定と開発者の確定の区別。** ops の集計(`ops status` / `funnel` の `developer` と `developerSources`)は、actor が `factory:` で始まる行を数えない。自動確定は新しい項目 `automaticSources` に分けて数える。外から `actor` を受ける入口(`/judge` の確定、`approve-spec`、`reopen`)は、`factory:` で始まる名前を拒否する(大文字小文字と前後の空白は無視する)。

#### 追加した DB(すべて `CREATE TABLE IF NOT EXISTS` の追加だけ。既存の表・列は変えていない)

| 表 | 主な列 | 用途 |
|---|---|---|
| `side_judgements` | `proposal_id`, `side`(`codex`/`claude`。いまは `claude` だけ書く), `run_id`, `model`, `prompt_version`, `e6_llm_verdict`, `e6_reason`, `e6_evidence`, `e6_evidence_verified`, `e6_final_verdict`, `e6_review_flag`, `e6_latency_ms`, `verdict`, `reject_category`, `reject_subtype`, `reason_for_user`, `reason_internal`, `spec_json`, `scaffold_meta_json`, `extension_needed_json`, `confidence`, `latency_ms`, `created_at`。一意: `(proposal_id, side, run_id)` | Codex 以外の側の判定(E6 と CX-01 をまとめて 1 行)。Claude の SPEC もここに残る |
| `judgement_reconciliations` | `proposal_id`, `codex_check_id`, `codex_judgement_id`(E6 で遮断なら NULL), `claude_judgement_id`, `prompt_version`, `outcome`(`match_approve`/`match_reject`/`match_card`/`match_extension`/`mismatch`), `differences_json`, `auto_confirm`(照合時の設定), `applied_judgement_id`, `apply_error`, `applied_at`, `created_at`。一意: `(proposal_id, codex_check_id, COALESCE(codex_judgement_id,0), claude_judgement_id)` | 一致かずれかの判定結果と時刻。自動確定したときは確定の行の id |
| `proposal_reopenings` | `proposal_id`, `judgement_watermark`, `side_judgement_watermark`, `prior_reason_code`, `prior_reason_text`, `reason`, `actor`, `created_at` | 再審査に戻した記録と理由 |

#### 設定

| キー | 値 | 初期値 | 意味 |
|---|---|---|---|
| `dual_judgement_auto_confirm` | `on` / `off` | 切(行を作らない) | 2 つの判定が一致した提案を自動で確定する |
| `proposal_reopen_enabled` | `on` / `off` | 切(行を作らない) | 再審査に戻す操作を受け付ける |

- 行がない・`on` 以外の値は、すべて「切」として扱う。
- 切り替え: `ops` の `settings set <キー> on`(または `off`)。`on` / `off` 以外の値は拒否する。使うたびに読み直すので、再デプロイは要らない。

#### API(すべて `ADMIN_PIPELINE_TOKEN` の Bearer が必要)

| メソッドとパス | 内容 |
|---|---|
| `POST /admin/proposals/:id/side-judgement` | 判定した側を指定して記録する。本文: `{ side: "claude", runId, model, promptVersion, e6: {verdict, reason, evidence, latencyMs}, cx01: <record_ai と同じ形の判定> \| null }`。E6 の最終判定はサーバーが計算する。pass なら `cx01` が必須、遮断なら `cx01` は読まない。応答: `{ status: "recorded" \| "already_recorded", judgement, reconcile }`。`side: "codex"` は `400 codex_uses_existing_endpoints` |
| `GET /admin/pipeline/side-judgements/pending?side=claude&promptVersion=V&limit=N` | Claude が判定すべき審査待ちの提案(未判定、または版 V より古い記録しかないもの)。signals と既存ルールの一覧つき |
| `GET /admin/pipeline/reconciliations?outcome=mismatch&limit=N` | 照合の一覧(新しい順)。2 つの判定・理由と、確定の行を並べて返す。E6 については両側の `e6`(遮断を決めた層 `blockedBy`、L1 の hard パターン、L3 の判定・理由・証拠・証拠の確認、`reviewFlag`)も返す。確定の行は、照合のあと(版の繰り上げで再判定した判定の確定を含む)の最初の確定。照合のあと再審査に戻した場合は `reopenedAfter: true` |
| `GET /admin/pipeline/reconciliations/stats` | 提案ごとの最新の照合を、結果ごとに数える。確定で通す / 確定で却下 / 未確定 / 再審査に戻した(この 4 つで合計)と、そのうちの自動確定、ずれた割合、照合なしで確定された提案の数(最初の Claude の記録以降) |
| `POST /admin/proposals/:id/reopen` | 本文 `{ actor, reason }`。確定した CX-01 の却下を審査待ちに戻す。通知は出さない。`proposal_reopen_enabled` が切のあいだは `409 reopen_disabled` |

既存の API(`/admin/pipeline/screening`、`/check`、`/judge`、`/approve-spec`、`/amend-spec`)の入力と応答の形は変えていない。

外から受ける `actor` に `factory:` で始まる名前(大文字小文字と前後の空白は無視)は、`/judge` の確定(`400 invalid_confirmation`)、`approve-spec`(`400 invalid_spec_approval`)、`amend-spec`(`400 invalid_spec_amendment`)、`reopen`(`400 invalid_reopen`)のどれでも拒否する(2026-12-01 追記。[信号の PRD](2026-12-01-factory-signals-and-token-scopes.md) の N-2)。

2026-12-01 追記: `reconciliations/stats` は、再審査に戻したあと照合し直す前に確定された提案を「再審査に戻した」に残さず、結果ごとの集計から外して「照合なしで確定された提案の数」に数える(同じ PRD の N-1)。権限を絞ったトークンでの読み書きは、同じ PRD の入口ごとの権限の表を参照。

#### CLI(`packages/pipeline`)

```sh
pnpm --filter @daifugo/pipeline dual list --outcome mismatch   # ずれた提案の 2 つの判定と理由を並べて表示
pnpm --filter @daifugo/pipeline dual list --json --limit 20
pnpm --filter @daifugo/pipeline dual stats                      # 影運転の評価用の集計
pnpm --filter @daifugo/pipeline dual pending --prompt-version cx01-v21   # Claude の作業一覧(JSON)
pnpm --filter @daifugo/pipeline dual record --file claude.json  # claude.json に proposalId と上の本文
pnpm --filter @daifugo/pipeline dual reopen --proposal-id ID --actor qsona --reason "誤った却下"
```

ずれた提案の確定は、これまでどおり `confirm` / `review` で行う。

### 置いた仮定

裁定してほしい順に並べる。

| 仮定 | 理由 | 覆ったときの影響 |
|---|---|---|
| 自動確定の行は `decided_by='developer'`、`actor='factory:dual-judgement'` で入れる | `nextQueued` / `implementation` / `existingRules` が `decided_by='developer'` を要求する。`decided_by` の CHECK 制約に値を足すには表の作り直しが要り、「追加だけ」に反する。`actor` で人間の確定と区別でき、`stats` もこれで自動確定を数える | `decided_by` に新しい値を入れるなら、表の作り直し(移行)と、上の 3 か所の条件の変更が要る |
| 「切」の間に一致した提案は、あとで「入」にしてもさかのぼって確定しない。自動確定は、照合の行を新しく作った時点で設定が「入」のときだけ | 影運転中に開発者が見て待っている提案が、切り替えた瞬間に動くのを避ける | さかのぼって確定するなら、`auto_confirm=0` で一致の行を対象に確定する一括コマンドを足す |
| 既存の `judgements` の `decided_by='ai'` の行と `proposal_checks` は、すべて `codex` の判定とみなす(§7 の 1 つ目) | PRD の想定どおり。審査の CLI は Codex だけが使ってきた | 他の側の行が混ざっていたら、照合の Codex 側が誤る |
| 「エンジン拡張が要る」は `verdict='needs_review'` かつ `extensionNeeded` が非 null で表す(§7 の 2 つ目)。照合では拡張の一致を先に見て、そのあとで「要確認ならずれ」を当てる | `parseAiJudgement` が `extensionNeeded` を `needs_review` のときだけ許す。順番を逆にすると、拡張の一致に届かない | 判定の出力に拡張の専用の値を足すなら、`cxView` を直す |
| 「却下の区分」は `rejectCategory` で比べ、`rejectSubtype`(A1 などの細分)は比べない | 要素 2 の「区分」はカテゴリの粒度と読んだ。細分まで比べると、ずれが増える | 細分も比べるなら `compareViews` に 1 行足す |
| どちらかが E6(注入検査)で遮断したときは、両側とも E6 で遮断し、最終判定(`block_soft` / `block_card`)と L3 の判定(`clean` / `suspicious` / `injection`)が同じで、どちらも `reviewFlag`(人の確認が要る印)が立っていないときだけ一致とする。それ以外は `e6` の違いとして、ずれにする。たとえば Codex が E6 で `block_soft`、Claude が CX-01 で `inappropriate` の却下なら、ずれ | E6 の最終判定は両側とも同じ L0〜L2 から計算する。L1 の hard パターンなど静的な層だけで遮断が決まると、L3 が割れていても(両方 `clean` でも)最終判定は同じになる。最終判定だけを比べると、2 つの側が同じ判定を出していないのにカードが自動で出てしまう。この場面は既存の `finalizeDetection` が `reviewFlag` を立てて人に回している | 条件を緩めるなら `compareViews` の E6 の分岐を直す。ずれが増えすぎるなら、L3 の判定の一致だけを見る形に戻す案がある |
| L0(不可視文字・長さ超過)や L2(コードブロック・URL など)だけで決まった `block_soft` は、両側の L3 の判定が同じで `reviewFlag` が立っていなければ一致として、却下を確定する(カードは出ない) | これらの遮断は、既存の流れでも `reviewFlag` を立てない形式上の遮断で、PRD の「両方が同じ区分で却下」に当たると読んだ。両方が `block_soft` の場合は PRD に記述がない | 形式上の遮断も開発者に回すなら、E6 の一致を `block_card` に限る |
| Claude の記録は、E6 と CX-01 を 1 回の実行で 1 行にまとめる。E6 の最終判定は申告を受けず、保存済みの L0〜L2 と Claude の L3 から、Codex と同じ `finalizeDetection` でサーバーが計算する | 一致をサーバーが決めるため。Claude はクラウドで両方を続けて実行する想定 | E6 と CX-01 を別々に記録するなら、API を 2 つに分ける |
| 版の比較は、両側が CX-01 まで進んだときだけ行う。E6 で遮断した側があるときは、版を見ずに照合する | E6 の判定は CX-01 のプロンプトの版に依存しない。E6 の検査は版の繰り上げで再実行されない | — |
| 再審査に戻せるのは CX-01 の却下だけ。E6(注入検査)の却下は `409 e6_rejection_not_reopenable` | `proposal_checks` は提案 1 件に 1 行で作り直せず、カードも確定済み。E6 を戻すと、注入検査を通らないまま審査に進む経路ができる | E6 の却下も戻すなら、検査をやり直す仕組み(check の再記録)とカードの扱いを決める必要がある |
| 再審査に戻すとき、`status_changed_at` は動かさない(`updated_at` だけ更新する) | `status_changed_at` を進めると、利用者のマイ提案に未読の印が付く。通知を出さない方針に合わせた | 下の「設計側に相談したい点」1 を参照 |
| 再審査に戻すとき、同じ作者が同じ内容を審査中・実装中に持っていたら `409 duplicate_inflight` にする。匿名の同時 1 件の上限は確認しない | 前者は一意 index に当たるため避けられない。後者は開発者の操作なので、上限を超えても通す | 匿名の上限を守るなら、戻す前に `hasInflight` を確認して拒否する |
| 再審査に戻したあと、戻す前と同じ `runId` で Claude が記録したら `409 run_id_used_before_reopen` にする(新しい記録として受け付けない)。戻す前の行は照合にも作業一覧の判定にも使わない(M-4) | `side_judgements` の一意制約 `(proposal_id, side, run_id)` のため、同じ `runId` の行を新しく作れない。Claude の実行は実行ごとに新しい `runId` を使う想定なので、実害は小さい | 同じ `runId` も受けるなら、一意制約に再審査の境界を含める(表の作り直しが要る) |
| 照合の確定(`resolution`)は、照合の時点で効いていた再審査の境界より後、照合のあとの最初の再審査の境界までにある、最初の確定の行とする。確定の元が照合した Codex の判定でなくてもよい(M-2) | 「ずれ → 版の繰り上げで Codex だけ再判定 → 開発者が確定」の順でも、開発者がどう確定したかを拾うため | 照合した判定そのものの確定だけを数えるなら、範囲の条件を元に戻す |
| Claude の記録は、審査待ちの提案だけ受け付ける(Codex の `record_ai` と同じ)。開発者が先に確定した提案には、あとから Claude の判定を記録できない | 既存の規則に合わせた | 影運転の評価で、開発者が先に確定した提案の分だけ集計から漏れる。漏れが問題なら、確定済みの提案にも記録だけは許す |

### 詳細仕様の変更

| 変更 | 理由 |
|---|---|
| 判定した側の記録の API は、`side` を引数で受けるが、いまは `claude` だけを受け付ける。Codex は既存の `/check` と `/judge record_ai` のまま | Codex の記録を新しい表にも二重に書くと、どちらが正かが曖昧になる。Codex の判定実行(スコープ外)を変えずに済む |
| 統計は「提案ごとの最新の照合」だけを数える | 版の繰り上げで照合し直すと、同じ提案が複数回数えられるため |
| 統計に「再審査に戻した(`reopened`)」と「照合なしで確定された提案の数(`confirmedWithoutReconciliation`)」を足した。照合のあと再審査に戻した提案は、戻す前の確定で確定済みと数えない | 完了レビューの指摘 M-2。影運転の評価で、数え漏れと二重の数え方を避ける |
| 再審査に戻す操作に設定 `proposal_reopen_enabled`(初期値は切)を足した | 設計側の判断。利用者に見える変化(マイ提案が「却下」から「審査待ち」に変わる、2 度目の却下で通知が出ない、匿名の利用者の枠を占める)があり、開発者のレビューが済んでいないため |
| ops の集計で、自動確定を `developer` / `developerSources` から外し、`automaticSources` に分けた | 完了レビューの指摘 M-6。人間の確定の件数に自動確定が混ざらないようにする |
| 「一致で拡張が要る」は状態を変えず、照合の行だけを残す。拡張の作業項目は作らない | PRD の「確定はしない(既存の拡張前提の流れに乗せる)」のとおり。既存の流れでは、拡張の提案は確定待ちの一覧に出て、開発者が `design:handoff` を使う |

### 検証

- 環境: Node v26.5.0(fnm)、pnpm 11.17.0。`pnpm install` のあと `pnpm verify` を実行。
- `pnpm verify` の結果(format:check / lint / lint:design / typecheck / test / build がすべて成功、終了コード 0)。テストの末尾:

```
 Test Files  187 passed (187)
      Tests  1467 passed (1467)
```

- 追加したテスト:
  - `packages/server/src/pipeline/dual-judgement.test.ts`(14 件): 影運転で状態を変えないこと、「入」での通す・却下・カードの自動確定(状態と通知が開発者の確定と同じ、SPEC は Codex)、ずれ・要確認・片方だけ・拡張の一致で状態を変えないこと、片方だけのカードを出さないこと、L1 の hard パターンだけで決まった遮断(両側の L3 が clean)ではカードを出さないこと、E6 の遮断と CX-01 の却下をずれとすること、両側 suspicious の軽い遮断は却下を確定すること(カードなし)、同じ内容が審査中にあると再審査に戻せないこと、同じ側・同じ版の記録し直し、版が違う判定と照合しないこと、版の繰り上げによる再判定のあとに照合すること、入力の検査、Claude の作業一覧、再審査に戻す操作(通知なし・未読を増やさない・両側の再判定・既存の確定で確定できる)、E6 の却下を戻せないこと、設定の読み方、切の間の一致をさかのぼらないこと。
  - 同じファイルの「完了レビューの指摘への対応」(7 件): I-1(E6 でずれた提案の詳細に、遮断を決めた層・L3 の理由と証拠・両側の reviewFlag が出る)、M-1(自動確定の例外を `apply_error` に残す / 照合の例外を外へ出さない)、M-2(a)(ずれ → Codex だけ再判定 → 開発者が確定、を拾う)、M-2(b)(c)(再審査に戻した提案を確定済みと数えない、照合なしの確定を数える)、M-4(戻す前と同じ `runId` を受け付けず照合にも使わない)、M-6(外からの `factory:` の actor を拒否する)、再審査に戻す操作が設定の切(既定)で 409 になり状態を変えないこと。
  - `packages/server/src/operations/repository.test.ts`(1 件): 自動確定を `developer` / `developerSources` に入れず、`automaticSources` に数えること。
  - `packages/server/src/app-server.test.ts`(1 件): 新しい API の権限・メソッド・入力検査と、Codex の `/check`・`record_ai` のあとに照合が呼ばれること。
  - `packages/pipeline/src/dual.test.ts`(4 件): ずれた提案の 2 つの判定と理由を並べた表示、E6 の遮断を決めた層・L3 の理由と証拠・reviewFlag の表示、集計の表示、照合なしの確定と再審査に戻した件数の表示。
- 既存のテストで変えたのは 2 か所だけ。`package-scripts.test.ts` の実行スクリプト一覧に `dual` を足した。`operations/repository.test.ts` の `status.judgements` の期待値(`toEqual`)に、新しい項目 `automaticSources`(すべて 0)を足した。既存の期待値は緩めていない。
- ローカルの動作確認: 一時 DB(scratchpad)と仮のトークンでビルド済みのサーバー(`packages/server/dist/bin.js`)を起動し、`dual stats` / `dual list` / `dual pending` / `dual reopen`(存在しない提案で 404)を実行して、API と CLI がつながることを確かめた。同じ一時 DB に対して `ops.js settings set dual_judgement_auto_confirm on` が通り、`yes` は `Invalid setting value` で拒否されることも確かめた。Claude の判定の記録から自動確定までの通しは、サーバーのテスト(実 SQLite)で確かめ、HTTP 経由では通していない。
- 実際の `codex app-server` の起動、本番の API・DB・`fly` には触れていない。

### 積み残し・提案

- **設計側に相談したい点**
  1. 再審査に戻すと、利用者のマイ提案の表示が「却下」から「審査待ち」に変わる。2 度目の却下では通知が出ない(通知は利用者・種類・提案 id で重複を防いでいるため。`NotificationService.publishProposal` の `dedupeKey`)。匿名の利用者なら同時 1 件の枠を占める。未読の印は付けない(`status_changed_at` を動かさない)。設計側の判断で、操作は設定 `proposal_reopen_enabled`(初期値は切)の後ろに置いた。**開発者が見え方を決めるまで「入」にしない。**
  2. 日次報告に「ずれた件数」を載せる(要素 2)のは、この PRD では作っていない。`dual stats` の値を読めば作れる。
- **自動確定を「入」にする前に開発者が決めること**
  1. L0(不可視文字・長さ超過)や L2(コードブロック・URL など)だけで決まった `block_soft` を、両側の L3 の判定が同じで `reviewFlag` が立っていなければ、自動で却下を確定してよいか(仮定のとおり。設計側は「いまのままでよい」と判断済み)。
- **本番で使う前の注意**
  1. 再審査に戻す操作は、この変更より古い版のサーバーへ戻す可能性がなくなってから使う。古い版のサーバーは `proposal_reopenings` を読まないため、戻した提案は審査待ちのまま、再判定にも確定待ちの一覧にも出ずに止まる(DB は壊れない)(M-3)。
  2. パイプラインのトークンの分離は、**Claude の実行に本番のトークンを渡す前**に済ませる(M-8)。
- **本番で「入」にする前に必要な手順**
  1. Claude の側の判定の実行(スコープ外)を用意し、`side-judgement` の API に記録が届くことを確かめる。
  2. Claude の実行には、Codex と同じ `ADMIN_PIPELINE_TOKEN` を渡さず、判定の記録と作業一覧だけを呼べる権限の狭いトークンを分ける。いまの実装では、同じトークンで `record_ai`・`approve-spec`・`reopen` も呼べる。提案の本文は信頼できない入力なので、注入で Claude 側の実行が乗っ取られたときの被害を絞るため。トークンを分ける仕組みは、この PRD では作っていない。
  3. 影運転で照合の記録をためる(要素 2 の「最初の 20 件」)。`dual stats` と `dual list --outcome mismatch` で、ずれた割合と開発者の確定を確かめる。
  4. 本番で `ops settings set dual_judgement_auto_confirm on` を実行する。本番の `ops` の起動手順(`fly ssh console` から `node packages/server/dist/ops.js` を呼ぶ形でよいか)は未確認。
- **[変更不可] への提案**: なし。
- **積み残し**: Claude の判定を、開発者が先に確定した提案にも記録できるようにする件は、今回はやらない(設計側の判断)。その分は影運転の集計から漏れるので、`confirmedWithoutReconciliation` で件数だけ見えるようにした。
- **残した制限**: E6 の却下は戻せない。照合は審査待ちの提案だけで行う。パイプラインのトークンは 1 種類のまま。
- **触っていないもの**: 依頼の制約により、`docs/status.md`・`docs/decision-log.md`・dev-state(`STATUS.md` と plans)は更新していない。
