# エンジン拡張: プレイヤーが自分から起こす宣言(player declaration)

- 日付: 2026-12-03 / 状態: 下書き(開発者の承認前。実装していない)
- きっかけ: 提案「エクゾディア」。CX-01 が `needs_review` + `extensionNeeded` を返し、開発者が拡張を進めると決めた(2026-12-03)
- 関連: [rule choice contract v2](2026-07-31-rule-choice-contract-v2-design.md)、[integer choice と afterPass](2026-08-31-integer-choice-after-pass-design.md)、[reaction window(起草中)](2026-12-01-reaction-window-extension.md)、[E01 §2.5・§2.10・§2.11](../epics/E01-game-engine.md)
- 行番号は調査時点(commit `3465b18`)のもの。hook・型の名前はすべて仮

提案の本文(提案者が書いたデータ):

> すべてのマークの3が手札に揃っている時、その場で勝利を宣言することができる、順位は宣言したタイミングに従う

## 1. 隙間があるか

審査が挙げた 2 点を code で確かめた。1 点目は実在し、2 点目は実在しない。

| 審査の見立て | 結論 | 根拠 |
| --- | --- | --- |
| 手番に関係なく、プレイヤーが自分から起こせる入力がない | 実在する | `reduceGame` は `play` / `pass` を手番の人からしか受けない(`engine/reducer.ts` 1629〜1634)。`ruleInput` は `pendingChoice` があるときだけ通る(同 945〜953)。`requestChoice` を返せる hook は `afterPlay` と `onGameStart` だけ(`engine/effects.ts` `effectAllowed`)。README 43 行、E01 §2.11、`judge-prompt.ts` 94・106 行が「宣言は対象外」と明記している |
| 宣言時点の空き順位であがりにする入口がない | 実在しない | `forceRank { player, rank: 1 }` は `forceStanding` → `nearestAvailableStanding`(`engine/standing.ts` 127〜145)を通り、1 位が埋まっていれば 2 位、3 位の順に、空いている最上位を割り当てる。これは宣言時点の空き順位と同じ |

`forceRank` で順位を決めた人は、手札を出し切った人と次の点が違う。どれも新しい語彙を足す理由にはならないと判断した(§9 の Q7 で確認する)。

- `status` が `retired` になり、event は `playerRetired`。画面の「〇位であがり!」の toast は `playerFinished` だけを読むので出ない(`web/src/game/table.ts` 124 行)。席の順位は `finishedRank` から出る
- 残りの手札は非公開のまま `excluded` へ移る。札を見せたいルールは、先に `moveCards`(hand → discard)を返せば、既存の「捨てたカード」の知らせに札面が出る
- 最後に出した人や `finished` を見るルールは反応しない。2あがり禁止(r0004)が反応しないのは意図どおり。都落ち(r0009)は `afterPlay` で出した人の 1 位を見るので、宣言で 1 位が決まっても前回の大富豪は落ちない

### 拡張なしの近似(案 0)

`onGameStart` と `afterPlay` で、3 を 4 枚持つ人に `requestChoice { kind: 'integer', min: 0, max: 1, defaultValue: 1 }` を出し、1 なら `forceRank` する形は、いまの語彙で書ける見込みである。この要求は整数の検証(`effects.ts` 649〜665)を通り、`requestChoice` は両方の hook で許されている。ただし整数の choice の test は `onGameStart` からのものだけで(`rules/choice.test.ts` 500 行)、`afterPlay` から整数を聞く経路は動かして確かめていない(未確認)。早く宣言するほど順位がよいので、エクゾディア単体の勝敗はほぼ同じになる。ただし次の欠点がある。

- エンジンが聞く形であり、本人が起こす宣言ではない。答えるまで全員の進行が止まる
- 聞かれている席とルール名が全員に配信される(`server/room/view.ts` 437〜448)。断っても、3 を 4 枚持っていることが伝わる
- パスのあと(`afterPass` は `requestChoice` 不可)や、ほかのルールの `moveCards` で 4 枚そろった直後には聞けず、次に誰かが出すまで遅れる
- 入力が 0〜1 の slider になり、待っている人への文言が「前回の大貧民が回数を決めています」に固定されている(`web/src/App.tsx` 1868)

提案の「その場で」「宣言することができる」を満たすには拡張が要る。この文書は拡張の設計である。

## 2. 設計の要点

- ルールは「いま誰が何を宣言できるか」を返す hook と、「宣言されたときの Effect」を返す hook を持つ。押せるかどうかの検証、順序、回数の制限、画面、AI の席の代行はエンジンと server が持つ
- 新しい Effect は足さない。宣言から返せるのは既存の Effect の一部だけなので、ルールが届く範囲(E07 §2.4)は広がらない。広がるのは「いつ起こせるか」だけである
- hook は語彙を足す順序の最後だが、ここでは避けられない。足りないのは「プレイも choice の要求もないときに、ルールの code を呼ぶ起点」であり、既存の計算から導く値、Effect の payload、新しい Effect、`engineFeatures` のどれも、既存の hook が呼ばれたあとにしか働かない。条件を `meta` の宣言にする形も、手札の条件を code なしで書く記法(DSL)が要るので取らない。条件を hook にするのは、エンジンが受理の検証と AI の席の代行に使い、画面が「条件を満たしたときだけボタンを出す」ために使うからである
- 宣言は入力待ちを作らない。押されなければ対局はいまと同じに進むので、宣言が原因で進行が止まることはない
- 受け付けるタイミング(§5)はエンジンの方針であり、ルールの語彙に入れない。タイミングの決定を後で変えても、ルールは書き直さずに済む。自分の手番だけに絞りたいルールは、hook の中で `context.game.turn` を見て絞れる

## 3. ルール境界

`RuleHooks` に 2 つ足す。`ENGINE_CONTRACT_VERSION` は 2 のままにする(`afterPass` を足したときと同じ扱い)。2 つの hook はルールの `contractVersion` に依存させず、「`requestChoice` を使うなら 2、それ以外は 1」という既存の導出(`judge-prompt.ts` 183 行)も変えない。宣言だけのルールは 1 になる。

```ts
// 純粋な問い合わせ。Effect を返さない。modifyLegality と同じ位置づけ
listDeclarations(context: RuleContext): DeclarationOffer[];

// エンジンが宣言を受理したあと、そのルールにだけ呼ぶ
onDeclare(
  context: RuleContext,
  declaration: DeepReadonly<RuleDeclaration>,
): Effect[];
```

ルールが返す形:

```ts
{
  player,                        // 宣言できる人。active の人だけ
  declarationId: 'exodia',       // ルール内で安定した ID
  messageKey: 'declare',         // ボタンの文言(meta.messages)
  confirmMessageKey: 'confirm',  // 確認の本文(meta.messages)
  automation: 'declare',         // AI・退出・切断中の席: 'declare' | 'ignore'
}
```

ルールが受け取る形:

```ts
{ player, declarationId: 'exodia' }
```

エクゾディアは次のように書ける(語彙が足りることの確認。SPEC ではない)。

```ts
onDeclare: (_context, { player }) => [
  { type: 'moveCards', from: { kind: 'hand', player }, to: { kind: 'discard' },
    cards: { kind: 'byRank', rank: '3' } },
  { type: 'forceRank', player, rank: 1 },
  { type: 'announce', messageKey: 'fired' },
],
```

`onDeclare` に許す Effect は `afterPass` と同じ 6 種(`forceRank` / `moveCards` / `skipTurns` / `reverseTurnOrder` / `setMemory` / `announce`)。`requestChoice`・`clearField`・`clearSuitBinding` は許さない。宣言のあとに選択を続ける形は、`pendingChoice` の継続処理に 3 つ目の起点を足すことになるので、必要な提案が出るまで見送る。

ルールが持ってはいけないもの:

- 押せるかどうかの最終判断。エンジンが受理の直前に `listDeclarations` を権威 state で呼び直し、一致する offer があるときだけ通す
- 同時の宣言の順序、受け付けるタイミング、回数の数え上げ
- ボタンの表示、確認の画面、残り時間
- AI の席をいつ動かすか。ルールが決めるのは `automation` の値だけ

エンジンが課す上限:

- 1 回の `listDeclarations` で返せる offer は 1 ルール 8 件まで(Effect の上限と同じ)
- 同じ `(ruleId, declarationId, player)` の受理は 1 ゲームに 1 回。押し直しによる `announce` の連発と、`automation: 'declare'` の offer が残り続けたときの無限の繰り返しを、構造で防ぐ。同じ宣言を複数回させたいルールは `declarationId` を変える

## 4. Ownership

| 領域 | 持つ側 |
| --- | --- |
| 宣言できる条件、宣言の効果 | ルール(2 つの hook) |
| 受理の検証、受理後の進行、回数の制限、`declared` event | engine(`core`) |
| 到着順の直列化、`turnSeq` と制限時間、AI・退出・切断中の席の代行、本人だけへの offer の配信 | server |
| ボタン、確認、知らせ | client。文言はルールの `meta.messages` と client の固定文 |

受理後の engine の処理順(1 回の reduce の中で完結させる):

1. 公開 event `declared { player, ruleId, declarationId }` を履歴に積む。誰が宣言したかを画面に出すために要る(`ruleFired` は人を持たない)
2. 宣言されたルールの `onDeclare` だけを呼び、既存の解決と適用を通す
3. active が 1 人以下なら、`onGameEnd` → `gameEnded`
4. 場に札があり、残った active の全員がパス済みなら、場を流して `afterFieldClear`(宣言した人が母数から抜けるため)
5. 手番の人が active でなくなったときだけ、次の手番を決める(`turnChanged`)。それ以外は手番を動かさない。宣言は手番を使わず、`turnCount` も増やさない

offer はその人自身の snapshot にだけ載せる。offer は手札から導かれるので、ほかの人に送るデータには入れない。ルールはもともと全員の手札を `context` で読めるので、ルールが届く情報は増えない。

## 5. 宣言を受け付けるタイミング(3 案)

server は部屋ごとに action を 1 件ずつ処理する(`reduceRoom`)。engine の state は、action と action のあいだでは必ず「誰かの手番待ち」か「choice 待ち」のどちらかにある。したがって 3 案の違いは、どの state で `declare` を受けるかである。

| | A: 自分の手番だけ | B: 誰の手番でも(推奨) | C: choice 待ち・mini-game 中も |
| --- | --- | --- | --- |
| 受ける state | `awaitingPlay` かつ `turn` が本人 | `awaitingPlay` | `awaitingPlay` と `awaitingChoice` |
| 「その場で」 | 満たさない。次の自分の手番まで待つ | 1 手の区切りで満たす。choice 待ちのあいだは待つ | 満たす |
| 「順位は宣言したタイミング」 | 満たす。ただし待つあいだに他の人があがると順位が下がる | 満たす | 満たす |
| 決定性・replay | `declare` を `SetAction` として記録。順序は記録順 | 同左 | 同左 |
| 同時の宣言 | 起きない(手番は 1 人) | server への到着順。記録された順が正 | 同左 |
| AI の席 | 既存の手番の timer の中で、出す前に宣言する | 手番でない席を動かす起点が新しく要る(§6) | 同左 |
| 切断中の席 | 同上 | 同上。宣言しなくても進行は止まらない | 同上 |
| 手番の人への影響 | なし | `turnSeq` が進むので、同時に送った手が `STALE_TURN` で落ちる(下記) | 同左 |
| 追加の難所 | なし | 上の 2 点 | 待ち中の choice が古くなる。対象の札(`optionCardIds`)、残りの要求(`continuation`)、mini-game の参加者は要求時に固定されているので、宣言で手札や順位が変わったら作り直しか取り消しが要る |
| 大きさ(§10) | 小 | 中 | 大 |

推奨は B。理由は 3 つある。

- A は「その場で」を満たさない。カードの移動(7 渡し、交換)で 4 枚そろった人は、自分の手番まで宣言できず、そのあいだに他の人があがれば順位が下がる
- C が B より増やすのは「choice 待ちの数秒〜最大 60 秒のあいだにも押せる」ことだけで、代わりに待ち中の choice を作り直す処理が要る。reaction window(起草中)が入ると、その窓も choice 待ちなので、衝突する箇所が増える
- B で作れば、A にしたいルールは hook の中で絞れる。逆はできない

B で決めておく server の扱い:

- `declare` は `turnSeq` を検査し、受理したら `turnSeq` を進める。「`turnSeq` が同じなら engine の state は同じ」という前提を保つためで、考え中の AI の手(`timers.ts` `#fireTurn`)が古い state に対して適用されるのを防ぐ
- 手番が変わらなかったときは `turnDeadlineAt` を引き継ぐ。宣言で手番の人の残り時間を延ばさない
- 手番の人が同時に送った手は `STALE_TURN` で落ちる。client は失敗を表示せずに捨てる(`App.tsx` 1484 の `invoke`)ので、選んだ札は残るが、出したつもりの手が出ていない状態になる。client が、まだ自分の手番なら新しい `turnSeq` で 1 回だけ送り直すようにする
- 宣言した人の `declare` が `STALE_TURN` になったときも、offer が残っていれば同じく 1 回送り直す

## 6. 決定性・replay・席の代行

- `declare` は通常の `SetAction`(`{ type: 'declare', player, ruleId, declarationId }`)として記録する。`persistence.ts` の `replayAction` は RoomAction 1 件を core の action 1 件へ写すので、代行の宣言も 1 件ずつ別の RoomAction として流す。受理されなかった宣言は記録しない
- `listDeclarations` は state の純粋な関数として呼ぶ。`hookCalls` を進めない。`onDeclare` の乱数は既存どおり `gameSeed:ruleId:hook:呼び出し回数` から作るので、ほかのルールとほかの hook の乱数列は変わらない
- AI の席・退出した席・切断中(AI 代行中)の席は、offer の `automation` に従う。`'declare'` なら server が代わりに宣言し、`'ignore'` なら何もしない。整数の choice が `defaultValue` をルールに決めさせているのと同じ考え方で、AI に効果の損得を推測させない。エクゾディアは `'declare'`
- 代行の起点(B の場合)は、action ではなく state から決める。「対局中で、自動の席に、未使用の `automation: 'declare'` の offer がある」あいだ、server が手番の席から席順に 1 件ずつ宣言する(`timers.ts` の `#specification` が state から timer を決めるのと同じ作り)。配った直後(`start` / `continue` / 次の戦への `advance` のあと)に条件を満たしている席と、offer を持ったまま切断した席も、これで拾える。エクゾディアは配った時点で成立することが多いので、対局の action のあとだけを起点にすると漏れる
- 切断は、通信の瞬断でも直ちに AI 代行へ切り替わる(`server/room/reducer.ts` 1006)。宣言は取り消せないので、切断中の席の代行は、切断中の手番の猶予(`disconnectedTurnLimitMs`、既定 5 秒)と同じ時間だけ待ってから行う。AI の席と退出した席は、AI の手番と同じ程度の間(0.4〜1.2 秒)で行う
- 接続中の人の手番が時間切れになったときの代打ちは、出すかパスするだけで、宣言はしない(§9 の Q4)。宣言は入力待ちを作らないので、宣言しなくても進行は止まらない
- simulation(`sim/simulate.ts`)と AI の先読み(`sim/api.ts`)は、配った直後と各 step のあとに、`automation: 'declare'` の offer を席順に適用する。これで全ルール共存の simulation が宣言の経路も通る

## 7. Backward compatibility

- 2 つの hook を持つルールがなければ、offer は常に空で、`declare` は常に拒否され、state・event・乱数は変更前と一致する。既存の 29 本のルールは触らないので、`rule-versions.json` の更新は要らない
- 公開 event `declared` は `context.game.history` にも入る。履歴を読む既存のルール(r0007・r0008・r0019・r0028・r0038・r0039)と `rules/suit-binding.ts`、`server/room/statuses.ts` は、どれも `played` / `passed` / `fieldCleared` / `ruleFired` を名指しで拾い、知らない種類を読み飛ばすので、`declared` が混ざっても結果は変わらない(code を読んで確認。`declared` は手番の完了として数えない)
- 既存の replay には `declare` が現れない。contract version と `SUPPORTED_CONTRACT_VERSIONS` は変えない
- 足すのは、省略可能な private state(受理済みの宣言の一覧)、snapshot の `declarations`、公開 event `declared`、socket の `game:declare`。古い client は `declarations` を読まないだけで、対局は続けられる
- `RuleChainPort` の新しい method は省略可能にし、既存の port の実装と test double を壊さない

## 8. エンドユーザーに見える UI と文言(案。開発者がレビューして決める)

375×812 を主に考える。どれも決定ではない。

**ボタンの場所と出すとき**

- 案 U1(推奨): 手札の上の案内の枠(`HandTray` の `notice`。choice の「〇〇 発動中」と同じ場所)に、条件を満たしているあいだだけ帯を出す。1 行目にルール名、2 行目に状況、右にボタン。自分の手番でなくても出す。choice 待ちと mini-game 中は出さない
  - 例: 「エクゾディア / 3 が 4 枚そろっています」[勝利を宣言]
- 案 U2: 「パス」「えらんだカードを出す」の行に 3 つ目のボタンを足す。375px では「えらんだカードを出す」が収まらなくなる
- 案 U3: 常に出し、条件を満たさないあいだは押せなくする。ルールの存在には気づけるが、常に 1 行を使い、宣言を持つルールが増えると収まらない

**押したあとの確認**

- 案 C1(推奨): 既存の `ConfirmDialog`。題はルール名、本文はルールの文言、ボタンは「宣言する」「やめる」
  - 例: 「いま宣言すると、その時点の順位であがります。取り消せません。」
- 案 C2: 確認なしで即時。速いが、押し間違いを取り消せない

**本人への気づかせ方**

- 案 N1(推奨): 帯が現れた時に 1 回だけ、本人に toast(既存の秘密の知らせと同じ層)。例: 「エクゾディア: 勝利を宣言できます」。帯は条件が続くあいだ残る
- 案 N2: 帯だけ。engine と client の追加が最も少ないが、手札を見ていないと気づかない
- 案 N3: 条件に関わる札を光らせる。offer に札の ID を足す必要があるので、初版には入れない

**ほかのプレイヤーへの知らせ**

- 宣言できる状態にあることは、ほかの人に一切見せない(手札の情報なので)
- 宣言されたとき: 既存の発動の cut-in(ルール名)に加えて、`declared` event から toast を出す。例: 「〇〇がエクゾディアを宣言!」。ルールが 3 を捨て札へ移せば、既存の「〇〇のエクゾディア / 捨てたカード」に札面が出る。席には既存どおり順位が出る
- `StateMarkers` は使わない。公開の継続状態を出す部品であり(server の `statuses.ts` の表から作る)、宣言できるかどうかは本人だけの情報だからである

## 9. 未決事項(開発者に聞くこと)

- Q1. 宣言を受け付けるタイミングは、A(自分の手番だけ)、B(誰の手番でも。choice 待ちのあいだは不可)、C(choice 待ち・mini-game 中も)のどれにするか。推奨は B(§5)
- Q2. §1 の近似(案 0。エンジンが聞く形)で済ませず、この拡張を作る、でよいか。推奨は作る。近似は聞かれた席が全員に見え、進行も止まる。なお、宣言を必要とする提案がほかにあるかは未確認である
- Q3. AI の席・退出した席・切断中の席の宣言は、ルールが offer ごとに決める(`automation`)、常に宣言しない、常に宣言する、のどれにするか。推奨はルールが決める。切断中の席だけは、瞬断で取り消せない宣言が起きないように、5 秒(切断中の手番の猶予と同じ)待ってから代行する。別案は、切断中の席では代行しない
- Q4. 接続中の人の手番が時間切れになったとき、代打ちは宣言しない、でよいか。推奨は宣言しない(宣言は本人の意思の表明であり、しなくても進行は止まらない)。別案は Q3 の指定に従う
- Q5. 同じ宣言を 1 ゲームに 1 人 1 回に制限してよいか。推奨は制限する(§3)。制限しないなら、別の上限(1 人 1 ゲーム 8 回など)が要る
- Q6. 画面は §8 の推奨の組(U1・C1・N1、宣言の toast あり)を出発点にして、実装時に 375×812 の画面でレビューする、でよいか
- Q7. 宣言で順位が決まった人は、既存の `forceRank` の扱い(`retired`、残りの手札は非公開で除外、「〇位であがり!」の toast なし)のままでよいか。推奨はそのまま。別案は `forceRank` の payload に「あがりとして扱う」指定を足す(`finished` にし、あがりの toast を出す)。新しい Effect は足さない
- Q8. 宣言で順位が動いても、ほかのルールは反応しない(例: 宣言で 1 位が決まっても都落ちは起きない)。初版はこれを既知の制約として受け入れてよいか。推奨は受け入れる。直すには「順位が決まったあと」の hook が要り、別の拡張になる
- Q9. B のとき、choice 待ちと mini-game 中は帯を隠す(推奨)か、押せない状態で残すか

設計上の選択(レビューで覆せる):

- hook を 2 つに分けた。別案は、offer に Effect を埋めて hook を 1 つにする形。snapshot のたびに Effect を計算することになり、1 つの hook が「純粋な問い合わせ」と「乱数を進める本実行」の 2 通りで呼ばれる。choice の下見で同じ二重性を扱っており、不純な hook への対処(`unexpected-choice-request`)が要った経緯があるので、分けた
- reaction window(起草中)とは別の仕組みである。reaction window はエンジンが特定の 1 人に短い窓を開き、効果の適用前に割り込む。宣言は本人が起こし、適用済みの state に対して働く。ただし `engine/reducer.ts`、`server/room/view.ts` の本人だけへの配信、`HandTray` の案内の枠、審査の prompt の version を両方が触るので、同時には実装しない

エクゾディアのルール側で決めること(拡張ではなく、再判定後の SPEC の材料): ジョーカーを 3 の代わりに数えるか、宣言のときに 3 を見せるか、革命中も同じ条件か。

## 10. 語彙の同期点と実装の大きさ

同じ変更で更新する場所:

1. `packages/core/src/rules/contract.ts`: `RuleHooks` と `RULE_HOOK_NAMES`(+2)、`DeclarationOffer` / `RuleDeclaration`、hook × Effect の表。`EFFECT_TYPES`・`RULE_INPUT_KINDS`・`MINI_GAME_IDS`・`ENGINE_FEATURES` は変えない
2. `packages/pipeline/src/judge-prompt.ts`: `CONTRACT` に 2 つの hook と許可 Effect、「現行契約で表現できないもの」(94 行)と `CRITERIA` の A1(106 行)から「宣言」を外し、自由入力だけを残す。履歴の説明に `declared`(手番の完了ではない)を足す。`CX01_PROMPT_VERSION` を上げ、`PROMPT_HASHES` に追記する。parity の test は語が prompt に現れることしか見ないので、周りの説明は rendered prompt を読んで確かめる
3. `packages/pipeline/src/app-server-judge.ts`: `CX01_OUTPUT_SCHEMA` の `hooks`(+2)
4. `packages/server/src/pipeline/service.ts`: `HOOKS`(+2)、`EFFECTS_BY_HOOK`(`listDeclarations` は空、`onDeclare` は 6 種)
5. `scripts/diff-guard.mjs`: 変更なし(`meta.json` の形は変えない)
6. `packages/rules/rule-versions.json`: 変更なし(既存のルールを触らない)

engine 側と周辺:

- core: `rules/chain.ts`(`EffectHook`、port の method)、`rules/in-process.ts`、`rules/safe-port.ts`、`rules/trusted-simulation.ts`(hook の一覧を直接持っている)、`engine/effects.ts`(`effectAllowed`、引数の型)、`engine/reducer.ts`(`declare` の処理と §4 の処理順)、`game/types.ts`(`GameAction`、`PublicGameEvent`、拒否の code、snapshot、private state)、`snapshot/snapshot.ts`、`protocol.ts`(`game:declare`、view の `declarations`、履歴の `declared`)、`sim/simulate.ts`、`sim/api.ts`、`rules/README.md`。`priority/effects.ts` の `conflictKeyOf` は、Effect を足さないので変えない
- server: `room/types.ts`、`room/reducer.ts`(`declare` の action、`turnSeq` と制限時間、`publicEngineEvents` の switch)、`room/socket-gateway.ts`、`room/timers.ts`(代行の起点)、`room/view.ts`(本人だけへの offer、`historyView` の switch)、`persistence.ts`(`replayAction`)、`rules/service.ts`(port の wrapper)
- web: `multiplayer/client.ts`、`App.tsx`、`screens/GameScreen.tsx`、帯の component(新規 1 つ)、`game/table.ts`(`declared` の知らせ)
- docs: `docs/epics/E01-game-engine.md`(§2.4 の action、§2.5.2、§2.5.6、§2.11、§5.3 の CX-01 の表)、`docs/epics/E12-tech-stack.md`(hook の一覧と「宣言は対象外」の記述)
- 自動で追従するもの: `packages/sim/src/classify.ts` と `judge-prompt-vocabulary.test.ts`(どちらも `RULE_HOOK_NAMES` を読む)

大きさの見積もり。基準は、hook 1 つと choice 1 種を足した commit `5c41ea5`(37 files、+1,207 / −131)。

| 案 | 見積もり | 基準との差 |
| --- | --- | --- |
| A | 約 40 files、1,200〜1,500 行 | hook が 2 つ、action と event が新しい分だけ増える |
| B(推奨) | 約 45 files、1,500〜2,000 行 | A に、手番でない人の action の経路、`turnSeq` の扱い、代行の起点、client の送り直しが加わる |
| C | B + 300〜500 行 | 待ち中の choice の作り直し。行数より、既存の choice の test を広く通し直す負担が大きい |

進め方(B の場合):

1. contract、engine、port、simulation、審査の語彙の同期。この段階では hook を持つルールがないので、本番に出ても挙動は変わらない
2. server(action、配信、記録、代行)と protocol
3. 画面。test 用のルールで 375×812 を確かめ、ここで開発者の画面のレビューを受ける
4. docs の更新と `pnpm verify`。その後に deploy と再判定(`design-extension` skill の手順)
