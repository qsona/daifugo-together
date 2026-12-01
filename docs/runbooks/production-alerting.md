# 本番アラート運用

本番停止と CI・デプロイ失敗を、Discord の通知専用チャンネルへ集約する。

## 1. Discord

1. 通知専用チャンネルで `チャンネルの設定` → `連携サービス` → `ウェブフック` を開く。
2. `Daifugo Alerts` という Incoming Webhook を作り、Webhook URL をコピーする。
3. GitHub の `Settings` → `Secrets and variables` → `Actions` で、Repository secret `DISCORD_WEBHOOK_URL` に URL を保存する。
4. Discord では通知専用チャンネルだけ `すべてのメッセージ` を通知する。

Webhook URL は、そのチャンネルへ投稿できる秘密値として扱う。リポジトリ、Issue、チャット、ログへ記録しない。

`.github/workflows/ci.yml` は CI 失敗、`.github/workflows/deploy.yml` は本番デプロイ失敗をこの Webhook へ送る。Secret が未設定なら通知ステップは安全にスキップする。

## 2. 外形監視

Better Stack Uptime の無料枠で、次の HTTP monitor を 1 本作る。

- 名前: `Daifugo Together production health`
- URL: `https://daifugo-together.fly.dev/health`
- Method: `GET`
- Check frequency: 1〜3分
- Required keyword: `"db":"ok"`
- Recovery period: 180秒
- 通知: メールまたはモバイル push を最低1つ有効にする

Discord にも障害開始を送る場合は、Better Stack の `Integrations` → `Exporting data` → `Outgoing webhooks` で Incident webhook を追加する。

- URL: Discord で作った Webhook URL
- Trigger: incident started のみ
- Method: `POST`
- Header: `Content-Type: application/json`
- Body template:

```json
{
  "content": "🚨 **Production health check failed**\n**$NAME**\n$CAUSE\n$URL"
}
```

保存後にテスト通知を送り、Discord に表示されることを確認する。Better Stack 側の外形監視は GitHub Actions とは独立して動くため、アプリ停止と CI 失敗を同じチャンネルで確認できる。

## 3. 告知直後

告知後 1〜2 時間は Discord 通知に加えて `fly logs --app daifugo-together` を開き、`uncaught_exception`、`socket_internal_error`、`rule_auto_disabled`、`rule_load_failure`、`ai_fallback`、`ai_turn_summary` を確認する。`ai_turn_summary` では1分ごとのAI手番数、fallback内訳、world数・候補評価数・模擬手数、queue/setup/search/wall time、worker再利用数のP95と最大値を見る。

## 4. ルールの自動無効化の通知

ルールが例外で自動的に無効になったとき(`rule_auto_disabled`)、サーバーが Discord に 1 回だけ通知する。開発者が手で無効にしたときは通知しない。

1. 通知を受けるチャンネルで、§1 と同じ手順で Incoming Webhook を作る。CI の通知と同じチャンネルでもよいが、GitHub の secret `DISCORD_WEBHOOK_URL` とは別に、本番サーバーの secret として設定する。
2. 本番サーバーの secret `RULE_ALERT_DISCORD_WEBHOOK_URL` に Webhook URL を保存する(`fly secrets set` は開発者が行う。値をコマンド履歴やチャットに残さない)。
3. 設定後、サーバーのログに `rule_alert_webhook_invalid` が出ていないことを確かめる。`https://discord.com/api/webhooks/...`(または `discordapp.com`)の形でなければ、通知は無効のまま起動する。

- 未設定(空)なら、通知の記録も送信もしない。設定する前に起きた無効化は、あとで設定しても送らない。
- 無効化と同じトランザクションで「未送信」の記録(表 `rule_disable_alerts`)を残し、コミットのあとで送る。送れなかったものは、起動時と 5 分ごとに送り直す。20 回失敗したら送り直しをやめる(`status = 'failed'`)。失敗はログの `rule_alert_send_failed`(`code` は `http_404`、`timeout`、`network` など。URL は出さない)。
- 送信が成功してから「送信済み」と記録するまでの間にサーバーが落ちると、再起動のあとでもう一度送る(二重に届くことがある)。停止のときは、送信中の 1 件の完了を最大 5 秒待ってから DB を閉じる。
- 未送信(`pending`)と打ち切り(`failed`)の件数は、`GET /admin/factory/signals` の `ruleDisableAlerts` で読める。
- 本文の中の Markdown の記号はエスケープし、リンクの埋め込み(プレビュー)は出さない。送信は転送(リダイレクト)を追わない。
- 送れずに `pending` で残った通知は、通知先を外してあとで設定し直すと、そのときに送られる。
- 本文は、ルールの ID と名前、理由(例外の種類とフックの名前)、例外の件数、時刻(日本時間)。利用者の情報と、例外の詳細の本文は含めない。ルールの名前は提案に由来するので、メンションは効かせない(`allowed_mentions` を空にする)。

## 5. パイプラインの追加のトークン

追加のトークン(`ADMIN_PIPELINE_JUDGE_TOKEN` / `ADMIN_PIPELINE_READ_TOKEN`)の設定を誤ると(32 文字未満、ほかのトークンと同じ値、`ADMIN_PIPELINE_TOKEN` なし)、サーバーが起動しない。本番は 1 台構成なので、ゲームが止まる。設定の前に値を確かめ、設定の直後に `/health` が 200 を返すことを確かめる。

設定の手順と、どのトークンでどの入口が通るかは、[PRD の実装記録](../specs/2026-12-01-factory-signals-and-token-scopes.md) を参照。
