import { runFactoryImplementResolve } from './factory-implement-resolve.js';

// 窓口のセッションが、開発者の答えのあとに実行する入口。「常に許可」にしない。
process.exitCode = await runFactoryImplementResolve(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
});
