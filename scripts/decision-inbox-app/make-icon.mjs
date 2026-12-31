#!/usr/bin/env node
//
// 大富豪判断アプリのアイコンを、icon.svg から icon.png に書き出す。
// icon.svg を直したときだけ手で実行し、できた icon.png もコミットする:
//
//   node scripts/decision-inbox-app/make-icon.mjs
//
// 起動時にアプリの中で描かないのは、描いた結果がわずかでも変わると、Claude が
// 入っているアプリを組み直すため(そのとき、表示名がファイル名に戻る)。

import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const SIZE = 1024;
/** desktop.app.dock.setIcon が受け取る PNG の上限。 */
const MAX_BYTES = 256 * 1024;

const source = fileURLToPath(new URL('icon.svg', import.meta.url));
const output = fileURLToPath(new URL('icon.png', import.meta.url));

await sharp(source, { density: 144 })
  .resize(SIZE, SIZE)
  .png({ compressionLevel: 9 })
  .toFile(output);

const { size } = statSync(output);
if (size > MAX_BYTES) {
  throw new Error(`icon.png が大きすぎます: ${String(size)} バイト`);
}
console.log(
  `icon.png (${String(SIZE)}x${String(SIZE)}, ${String(size)} バイト)`,
);
