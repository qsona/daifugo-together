import { readFile } from 'node:fs/promises';

import type {
  ReconciliationDetail,
  ReconciliationStats,
} from '@daifugo/server';

import { formatReconciliation, formatStats } from './dual.js';
import { CX01_PROMPT_VERSION } from './judge-prompt.js';

const USAGE = `usage:
  dual list [--outcome match_approve|match_reject|match_card|match_extension|mismatch] [--limit N] [--json]
  dual stats [--json]
  dual pending [--prompt-version VERSION] [--limit N]
  dual record --file JUDGEMENT.json
  dual reopen --proposal-id ID --actor NAME --reason TEXT`;

function option(name: string): string | null {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : null;
}

function required(name: string): string {
  const value = option(name);
  if (!value) throw new Error(`${name} is required\n${USAGE}`);
  return value;
}

const token = process.env.ADMIN_PIPELINE_TOKEN?.trim();
if (!token) throw new Error('ADMIN_PIPELINE_TOKEN is required');
const baseUrl = new URL(
  option('--base-url') ??
    process.env.DAIFUGO_ADMIN_URL ??
    'http://127.0.0.1:3000',
);

async function request(
  path: string,
  init: {
    method?: 'GET' | 'POST';
    body?: unknown;
    query?: Record<string, string | null>;
  } = {},
): Promise<unknown> {
  const url = new URL(path, baseUrl);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value !== null) url.searchParams.set(key, value);
  }
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token!}`,
      ...(init.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`admin API returned non-JSON (${String(response.status)})`);
  }
  if (!response.ok) {
    throw new Error(
      `admin API ${String(response.status)}: ${JSON.stringify(body)}`,
    );
  }
  return body;
}

const command = process.argv[2];
const json = process.argv.includes('--json');

if (command === 'list') {
  const result = (await request('/admin/pipeline/reconciliations', {
    query: { outcome: option('--outcome'), limit: option('--limit') },
  })) as { items: ReconciliationDetail[] };
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (result.items.length === 0) {
    process.stdout.write('照合の記録はありません。\n');
  } else {
    process.stdout.write(
      `${result.items.map((item) => formatReconciliation(item)).join('\n\n')}\n`,
    );
  }
} else if (command === 'stats') {
  const result = (await request(
    '/admin/pipeline/reconciliations/stats',
  )) as ReconciliationStats;
  process.stdout.write(
    json ? `${JSON.stringify(result)}\n` : `${formatStats(result)}\n`,
  );
} else if (command === 'pending') {
  const result = await request('/admin/pipeline/side-judgements/pending', {
    query: {
      side: 'claude',
      promptVersion: option('--prompt-version') ?? CX01_PROMPT_VERSION,
      limit: option('--limit'),
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (command === 'record') {
  const file = required('--file');
  let input: unknown;
  try {
    input = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(
      `could not read judgement JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const proposalId =
    typeof input === 'object' &&
    input !== null &&
    'proposalId' in input &&
    typeof input.proposalId === 'string'
      ? input.proposalId
      : null;
  if (!proposalId) throw new Error('judgement JSON requires proposalId');
  const result = await request(
    `/admin/proposals/${encodeURIComponent(proposalId)}/side-judgement`,
    { method: 'POST', body: input },
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (command === 'reopen') {
  const proposalId = required('--proposal-id');
  const result = await request(
    `/admin/proposals/${encodeURIComponent(proposalId)}/reopen`,
    {
      method: 'POST',
      body: { actor: required('--actor'), reason: required('--reason') },
    },
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else {
  throw new Error(USAGE);
}
