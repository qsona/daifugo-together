import { CodexCliImplementer } from './codex-exec.js';
import {
  defaultImplementLockPath,
  runFactoryImplement,
} from './factory-implement.js';
import { SandboxExecRunner } from './factory-sandbox.js';

// 定期タスクが実行する入口。出力は runFactoryImplement が決めた行だけにする。
const codex = new CodexCliImplementer({ env: process.env });
const sandbox = new SandboxExecRunner();
let releaseLock: (() => void) | null = null;

// 実行の道具のタイムアウトなどで止められたら、子プロセスを止め、ロックを外す。
// 状態は段階ごとに保存してあるので、次の実行が続きから進める。
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
] as const) {
  process.once(signal, () => {
    codex.killAll();
    sandbox.killAll();
    releaseLock?.();
    process.exit(code);
  });
}

// 番人: 1 回の実行の期限 (9 分) を過ぎても終わらなければ、9 分半で子プロセスを
// 止めて終わる (受け入れ条件 7 の 10 分以内)。状態は段階ごとに保存してある。
setTimeout(() => {
  codex.killAll();
  sandbox.killAll();
  releaseLock?.();
  process.stderr.write('ERROR budget-exceeded\n');
  process.exit(1);
}, 570_000).unref();

process.exitCode = await runFactoryImplement(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  codex,
  sandbox,
  lockPath: defaultImplementLockPath(),
  onLocked: (release) => {
    releaseLock = release;
  },
});
