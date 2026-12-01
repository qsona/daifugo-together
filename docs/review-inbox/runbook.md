# 確認の窓口: 定期タスクの手順書

まず、次を 1 回だけ実行する(置き場所は、末尾の `/` まで含めて、このとおりに書く)。

```sh
fnm exec --using=26 node /Users/qsona/projects/daifugo-together/scripts/review-inbox.mjs pending --claim --dir /Users/qsona/dev-state/daifugo-together/inbox/
```

出力が `NONE` の 1 行なら、`NONE` とだけ返して、ここで終わる。通知は出さない。以下は読まなくてよい。

それ以外(`PENDING` や `INVALID` の行がある、または `ERROR` で終わった)なら、[runbook-details.md](runbook-details.md) を読み、その手順だけに従う。`--claim` が、返した依頼に「見せた」の記録をすでに付けている。
