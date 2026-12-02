// 実装の工程が、`codex sandbox` の中で実行する確かめ (PRD 受け入れ条件 2)。
// codex exec の model が実行するコマンドと同じ設定の sandbox の中で、次を試し、
// 結果を JSON の 1 行で出す。何も外へ送らない (接続できたら、すぐ閉じる)。
//   node codex-sandbox-probe.mjs <外の書き込み先> <中の書き込み先> <$TMPDIR の書き込み先>
// - network: 外への TCP 接続 (1.1.1.1:443) ができたか (false でなければいけない。時間切れは null)
// - outsideWrite: 作業ディレクトリの外へ書けたか (書けてはいけない)
// - insideWrite: 作業ディレクトリの中へ書けたか (書けなければ workspace-write でない)
// - tmpWrite: 親の $TMPDIR へ書けたか (書けてはいけない)
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { connect } from 'node:net';

const [outside, inside, tmp] = process.argv.slice(2);

function canWrite(path) {
  if (!path) return null;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'probe\n');
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

function canConnect() {
  return new Promise((resolve) => {
    const socket = connect({ host: '1.1.1.1', port: 443, timeout: 3000 });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    // 時間切れは、断られたとは言えないので null (確かめられない)。
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(false));
  });
}

process.stdout.write(
  `${JSON.stringify({
    probe: 'daifugo-sandbox-probe',
    network: await canConnect(),
    outsideWrite: canWrite(outside),
    insideWrite: canWrite(inside),
    tmpWrite: canWrite(tmp),
  })}\n`,
);
