import { runFactoryConfirm } from './factory-confirm.js';

// 確認の窓口のセッションが、開発者の答えのあとに実行する入口。
process.exitCode = await runFactoryConfirm(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
});
