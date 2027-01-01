import { ClaudeImplementer, implementCaller } from './claude-implement.js';
import { runFactoryImplement } from './factory-implement.js';
import { TrackedProcessPort } from './factory-implement-workspace.js';
import { SandboxExecRunner } from './factory-sandbox.js';

// 定期タスクが実行する入口。出力は runFactoryImplement が決めた行だけにする。
const claude = implementCaller(process.env);
const sandbox = new SandboxExecRunner();
// sandbox の外の子プロセス (git・gh・pnpm・cp)。止めるときは孫プロセスごと止める。
const processes = new TrackedProcessPort();
let releaseLock: (() => void) | null = null;

function stopChildren(): void {
  claude.killAll();
  sandbox.killAll();
  processes.killAll();
  releaseLock?.();
}

// 実行の道具のタイムアウトなどで止められたら、子プロセスを止め、ロックを外す。
// 状態は段階ごとに保存してあるので、次の実行が続きから進める。
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
] as const) {
  process.once(signal, () => {
    stopChildren();
    process.exit(code);
  });
}

// 番人: 9 分たっても終わらなければ、子プロセスを止めて終わる (受け入れ条件 7 の
// 10 分以内。build のあとに始まるので、10 分より短くする)。1 回の実行の期限
// (8 分半) は runFactoryImplement が守る。
setTimeout(() => {
  stopChildren();
  process.stderr.write('ERROR budget-exceeded\n');
  process.exit(1);
}, 540_000).unref();

process.exitCode = await runFactoryImplement(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  implementer: new ClaudeImplementer(claude),
  sandbox,
  process: processes,
  onLocked: (release) => {
    releaseLock = release;
  },
});
