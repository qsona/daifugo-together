// 実装の工程の予行。本番の管理 API にも GitHub にも触れずに、いまの commit を
// 一時ディレクトリに写し、既存の 8切り と同じ内容の仕様 1 件を、引き取りから
// PR を開くところまで通す。検収は本物の sandbox、Claude は本物の `claude -p`。
//
//   node packages/pipeline/scripts/implement-rehearsal.mjs          本物の Claude
//   node packages/pipeline/scripts/implement-rehearsal.mjs --fake   8切り の実装を返す偽物
//
// 先に `pnpm --filter @daifugo/pipeline build` が要る。gh と push の先は偽物で、
// 終わったら一時ディレクトリを消す (--keep で残す)。
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ClaudeImplementer,
  implementCaller,
} from '../dist/claude-implement.js';
import { TrackedProcessPort } from '../dist/factory-implement-workspace.js';
import { runFactoryImplement } from '../dist/factory-implement.js';

const fake = process.argv.includes('--fake');
const keep = process.argv.includes('--keep');
const repository = resolve(import.meta.dirname, '../../..');
const source = join(repository, 'packages/rules/r0001-eight-cut');
const ruleId = 'r9999-rehearsal-eight-cut';
const url = 'https://github.com/example/rehearsal';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'implement-rehearsal-')));
const remote = join(root, 'remote.git');
const inboxDir = join(root, 'inbox');
mkdirSync(inboxDir);
const git = (...args) =>
  execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
git('clone', '--quiet', '--bare', '--no-hardlinks', '.', remote);
git(
  '--git-dir',
  remote,
  'update-ref',
  'refs/heads/main',
  git('rev-parse', 'HEAD'),
);
git('--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');

const meta = JSON.parse(readFileSync(join(source, 'meta.json'), 'utf8'));
const spec = JSON.parse(readFileSync(join(source, 'SPEC.json'), 'utf8'));
const job = {
  id: 1,
  proposalId: '01REHEARSAL',
  phase: 'queued',
  attempt: 1,
  implementationAttempt: 1,
  ciRerun: 0,
  ruleId,
  slug: 'rehearsal-eight-cut',
  branch: null,
  prNumber: null,
  headSha: null,
  mergeSha: null,
  scaffoldSha: null,
  promptVersion: null,
  errorCode: null,
  errorNote: null,
  createdAt: 1,
  updatedAt: 1,
};
const item = () => ({
  job: { ...job },
  proposal: {
    id: job.proposalId,
    kind: meta.kind,
    prefectureCode: null,
    prefecture: null,
    name: meta.name,
    body: meta.description,
  },
  passedCheckId: 1,
  approvedJudgementId: 1,
  spec: {
    ...spec,
    source: { kind: meta.kind, title: meta.name, body: meta.description },
  },
  scaffoldMeta: { slug: job.slug, messages: meta.messages },
});
const jobs = {
  next: () => (job.phase === 'queued' ? item() : null),
  resume: () => item(),
  update: (_id, input) => {
    const { from, to, ...values } = input;
    if (job.phase !== from) return { status: 'conflict', error: 'stale' };
    Object.assign(job, values, { phase: to });
    return { status: 'updated', job: { ...job } };
  },
};
const admin = {
  jobs: () => Promise.resolve(job.phase === 'queued' ? [] : [{ ...job }]),
};

const inner = new TrackedProcessPort();
const ok = (stdout) =>
  Promise.resolve({ exitCode: 0, stdout, stderr: '', timedOut: false });
let pullRequestHead = null;
const processPort = {
  run: (input) => {
    if (input.command !== 'gh') {
      return inner.run({
        ...input,
        args: input.args.map((arg) =>
          arg === url ? pathToFileURL(remote).href : arg,
        ),
      });
    }
    const [group, action] = input.args;
    if (group === 'api') return ok('example\n');
    if (group === 'pr' && action === 'create') {
      pullRequestHead = git(
        '--git-dir',
        remote,
        'rev-parse',
        `refs/heads/rule/${ruleId}`,
      );
      return ok('');
    }
    if (group === 'pr' && action === 'list') {
      return ok(
        JSON.stringify(
          pullRequestHead === null
            ? []
            : [{ number: 1, headRefOid: pullRequestHead }],
        ),
      );
    }
    throw new Error(`unexpected gh ${input.args.join(' ')}`);
  },
};

// 偽物は、わざと整形を崩し、meta だけを今回のルールに合わせた 8切り を返す。
const fakeImplementer = {
  checkLogin: () => Promise.resolve(),
  run: () => {
    const content = (name) => readFileSync(join(source, name), 'utf8');
    return Promise.resolve({
      status: 'files',
      files: {
        'rule.ts': content('rule.ts')
          .replace(/ruleId: '[^']+'/u, `ruleId:   '${ruleId}'`)
          .replace(/proposalId: '[^']+'/u, `proposalId: "${job.proposalId}"`)
          .replace(
            /description:\n\s+'[^']+'/u,
            () => `description: ${JSON.stringify(spec.summary)}`,
          )
          .replace(
            /name: '[^']+'/u,
            () => `name: ${JSON.stringify(spec.name)}`,
          ),
        'rule.test.ts': content('rule.test.ts'),
      },
    });
  },
};

const env = {
  ...process.env,
  ADMIN_PIPELINE_TOKEN: 'rehearsal-not-a-token',
  DAIFUGO_ADMIN_URL: 'http://127.0.0.1:9',
  RULE_REPOSITORY_URL: url,
};
const claude = implementCaller(env);
const real = new ClaudeImplementer(claude);
// 手本には、いちばん近い既存のルールとして 8切り 自身が入る。写すだけで通らない
// ように、渡す前に外す。
const withoutAnswer = {
  checkLogin: () => real.checkLogin(),
  run: (input) => {
    const prompt = input.prompt.replace(
      /^BEGIN REFERENCE packages\/rules\/r0001-eight-cut\/(\S+) ([0-9a-f]+)\n[\s\S]*?^END REFERENCE packages\/rules\/r0001-eight-cut\/\1 \2\n/gmu,
      '',
    );
    if (/REFERENCE packages\/rules\/r0001-eight-cut\//u.test(prompt)) {
      throw new Error('the answer is still in the prompt');
    }
    return real.run({ ...input, prompt });
  },
};
const started = Date.now();
try {
  for (let run = 0; run < 3 && job.phase !== 'pr_open'; run += 1) {
    const code = await runFactoryImplement(['--inbox-dir', inboxDir], {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      env,
      admin,
      jobs,
      process: processPort,
      cwd: root,
      implementer: fake ? fakeImplementer : withoutAnswer,
      workRoot: join(root, 'work'),
    });
    if (code !== 0) break;
  }
  process.stdout.write(
    `REHEARSAL ${job.phase} seconds:${String(Math.round((Date.now() - started) / 1000))}\n`,
  );
  if (job.phase === 'pr_open') {
    for (const name of ['rule.ts', 'rule.test.ts']) {
      process.stdout.write(
        `--- ${name}\n${git('--git-dir', remote, 'show', `rule/${ruleId}:packages/rules/${ruleId}/${name}`)}\n`,
      );
    }
  } else process.exitCode = 1;
} finally {
  claude.killAll();
  inner.killAll();
  if (keep) process.stdout.write(`KEPT ${root}\n`);
  else rmSync(root, { recursive: true, force: true });
}
