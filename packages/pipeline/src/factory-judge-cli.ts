import { ClaudeCliCaller } from './claude-judge.js';
import {
  ChildProcessCodexRunner,
  defaultLockPath,
  runFactoryJudge,
} from './factory-judge.js';

// 定期タスクが実行する入口。出力は runFactoryJudge が決めた行だけにする。
const codex = new ChildProcessCodexRunner({ env: process.env });
const claude = new ClaudeCliCaller({ env: process.env });
let releaseLock: (() => void) | null = null;

// 実行の道具のタイムアウトなどで止められたら、子プロセスを止め、ロックを外す。
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
] as const) {
  process.once(signal, () => {
    codex.killAll();
    claude.killAll();
    releaseLock?.();
    process.exit(code);
  });
}

process.exitCode = await runFactoryJudge(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  codex,
  claude,
  lockPath: defaultLockPath(),
  onLocked: (release) => {
    releaseLock = release;
  },
});
