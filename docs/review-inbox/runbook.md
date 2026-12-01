# 確認の窓口: 定期タスクの手順書

まず、次を 1 回だけ実行する(`<置き場所>` は、定期タスクの文章が指定する絶対パス)。

```sh
cd /Users/qsona/projects/daifugo-together && fnm exec --using=26 node scripts/review-inbox.mjs pending --dir <置き場所>
```

出力が `NONE` の 1 行なら、`NONE` とだけ返して、ここで終わる。通知は出さない。以下は読まなくてよい。

それ以外(`PENDING` や `INVALID` の行がある、または `ERROR` で終わった)なら、[runbook-details.md](runbook-details.md) を読み、その手順だけに従う。
