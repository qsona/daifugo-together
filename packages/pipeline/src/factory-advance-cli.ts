import {
  defaultAdvanceLockPath,
  runFactoryAdvance,
} from './factory-advance.js';

// 定期タスクが実行する入口。出力は runFactoryAdvance が決めた行だけにする。
let releaseLock: (() => void) | null = null;

for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
] as const) {
  process.once(signal, () => {
    releaseLock?.();
    process.exit(code);
  });
}

process.exitCode = await runFactoryAdvance(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  lockPath: defaultAdvanceLockPath(),
  onLocked: (release) => {
    releaseLock = release;
  },
});
