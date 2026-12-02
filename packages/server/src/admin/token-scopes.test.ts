import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAppServer, type AppServer } from '../app-server.js';
import {
  ADMIN_ROUTES,
  type AdminRoute,
  resolveAdminTokenScope,
  SCOPED_ROUTE_PERMISSIONS,
  scopeAllows,
  scopedAdminTokensFromEnvironment,
} from './token-scopes.js';

const FULL = 'f'.repeat(40);
const JUDGE = 'j'.repeat(40);
const READ = 'r'.repeat(40);
const UNKNOWN = 'u'.repeat(40);

const apps: AppServer[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * どのトークンで、どの入口が通るか。ここは実装の表を読まずに書き下す
 * (実装の表を変えたら、このテストも意図して変える)。全権限はすべて通る。
 */
const EXPECTED: Record<AdminRoute, { judge: boolean; read: boolean }> = {
  'pipeline.screening.list': { judge: false, read: false },
  'pipeline.proposal.check': { judge: false, read: false },
  'pipeline.proposal.judge': { judge: false, read: false },
  'pipeline.proposal.approveSpec': { judge: false, read: false },
  'pipeline.proposal.amendSpec': { judge: false, read: false },
  'pipeline.jobs.next': { judge: false, read: false },
  'pipeline.jobs.get': { judge: false, read: false },
  'pipeline.jobs.list': { judge: false, read: true },
  'pipeline.jobs.update': { judge: false, read: false },
  'pipeline.jobs.fail': { judge: false, read: false },
  'pipeline.jobs.retry': { judge: false, read: false },
  'pipeline.sideJudgements.pending': { judge: true, read: false },
  'pipeline.sideJudgement.record': { judge: true, read: false },
  'pipeline.reconciliations.list': { judge: false, read: false },
  'pipeline.reconciliations.stats': { judge: false, read: true },
  'pipeline.proposal.reopen': { judge: false, read: false },
  'rules.get': { judge: false, read: false },
  'rules.enable': { judge: false, read: false },
  'rules.disable': { judge: false, read: false },
  'rules.priority': { judge: false, read: false },
  'rules.conflictEvents': { judge: false, read: false },
  'rules.setSnapshot': { judge: false, read: false },
  'factory.signals': { judge: false, read: true },
};

/** 入口ごとの、実際の HTTP の呼び方。 */
const REQUESTS: Record<
  AdminRoute,
  { method: 'GET' | 'POST'; path: string; body?: unknown }
> = {
  'pipeline.screening.list': {
    method: 'GET',
    path: '/admin/pipeline/screening',
  },
  'pipeline.proposal.check': {
    method: 'POST',
    path: '/admin/proposals/p1/check',
    body: {},
  },
  'pipeline.proposal.judge': {
    method: 'POST',
    path: '/admin/proposals/p1/judge',
    body: { action: 'record_ai', payload: {} },
  },
  'pipeline.proposal.approveSpec': {
    method: 'POST',
    path: '/admin/proposals/p1/approve-spec',
    body: {},
  },
  'pipeline.proposal.amendSpec': {
    method: 'POST',
    path: '/admin/proposals/p1/amend-spec',
    body: {},
  },
  'pipeline.jobs.next': { method: 'GET', path: '/admin/pipeline/next' },
  'pipeline.jobs.get': { method: 'GET', path: '/admin/pipeline/jobs/1' },
  'pipeline.jobs.list': { method: 'GET', path: '/admin/pipeline/jobs' },
  'pipeline.jobs.update': {
    method: 'POST',
    path: '/admin/pipeline/jobs/1/update',
    body: {},
  },
  'pipeline.jobs.fail': {
    method: 'POST',
    path: '/admin/pipeline/jobs/1/fail',
    body: {},
  },
  'pipeline.jobs.retry': {
    method: 'POST',
    path: '/admin/pipeline/jobs/1/retry',
    body: {},
  },
  'pipeline.sideJudgements.pending': {
    method: 'GET',
    path: '/admin/pipeline/side-judgements/pending',
  },
  'pipeline.sideJudgement.record': {
    method: 'POST',
    path: '/admin/proposals/p1/side-judgement',
    body: {},
  },
  'pipeline.reconciliations.list': {
    method: 'GET',
    path: '/admin/pipeline/reconciliations',
  },
  'pipeline.reconciliations.stats': {
    method: 'GET',
    path: '/admin/pipeline/reconciliations/stats',
  },
  'pipeline.proposal.reopen': {
    method: 'POST',
    path: '/admin/proposals/p1/reopen',
    body: {},
  },
  'rules.get': { method: 'GET', path: '/admin/rules/r1' },
  'rules.enable': { method: 'POST', path: '/admin/rules/r1/enable' },
  'rules.disable': {
    method: 'POST',
    path: '/admin/rules/r1/disable',
    body: { reason: 'manual' },
  },
  'rules.priority': { method: 'GET', path: '/api/admin/rules/priority' },
  'rules.conflictEvents': { method: 'GET', path: '/api/admin/conflict-events' },
  'rules.setSnapshot': { method: 'GET', path: '/api/admin/sets/s1/snapshot' },
  'factory.signals': { method: 'GET', path: '/admin/factory/signals' },
};

function stubs() {
  const notFound = () => ({ status: 'not_found' as const });
  return {
    screening: { pending: vi.fn(() => []), record: vi.fn(notFound) },
    pipeline: {
      pending: vi.fn(() => []),
      pendingConfirmations: vi.fn(() => []),
      recordAi: vi.fn(notFound),
      confirmE6Rejection: vi.fn(notFound),
      confirmCxRejection: vi.fn(notFound),
      approveSpec: vi.fn(notFound),
      amendSpec: vi.fn(notFound),
    },
    jobs: {
      next: vi.fn(() => null),
      active: vi.fn(() => []),
      resume: vi.fn(() => null),
      update: vi.fn(notFound),
      retry: vi.fn(notFound),
      fail: vi.fn(notFound),
    },
    dual: {
      pendingForSide: vi.fn(() => []),
      recordSide: vi.fn(notFound),
      reconcile: vi.fn(() => ({
        status: 'waiting' as const,
        reason: 'not_screening' as const,
      })),
      list: vi.fn(() => []),
      stats: vi.fn(() => ({}) as never),
      reopen: vi.fn(notFound),
    },
    rules: {
      get: vi.fn(notFound),
      enable: vi.fn(notFound),
      disable: vi.fn(notFound),
      priority: vi.fn(() => []),
      conflicts: vi.fn(() => []),
      snapshot: vi.fn(() => []),
    },
    signals: {
      signals: vi.fn(() => ({ status: 200 as const, body: {} as never })),
    },
  };
}

function totalCalls(services: ReturnType<typeof stubs>): number {
  return Object.values(services)
    .flatMap((group) => Object.values(group))
    .reduce((sum, fn) => sum + fn.mock.calls.length, 0);
}

async function start(scoped: { judge?: string; read?: string } | undefined) {
  const directory = mkdtempSync(join(tmpdir(), 'daifugo-scopes-'));
  directories.push(directory);
  writeFileSync(join(directory, 'index.html'), '<h1>app</h1>');
  const services = stubs();
  const app = createAppServer({
    webDistDir: directory,
    ...(scoped ? { adminScopedTokens: scoped } : {}),
    adminScreening: { token: FULL, service: services.screening },
    adminPipeline: {
      token: FULL,
      service: services.pipeline,
      jobs: services.jobs,
      dual: services.dual,
    },
    adminRules: { token: FULL, service: services.rules as never },
    adminSignals: { token: FULL, service: services.signals },
  });
  apps.push(app);
  const port = await app.listen(0, '127.0.0.1');
  return { baseUrl: `http://127.0.0.1:${String(port)}`, services };
}

async function call(
  baseUrl: string,
  route: AdminRoute,
  token: string | null,
): Promise<number> {
  const { method, path, body } = REQUESTS[route];
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await response.arrayBuffer();
  return response.status;
}

describe('トークンの権限の表', () => {
  it('表は、Bearer で守られた入口をすべて含み、書き下した期待と一致する', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ADMIN_ROUTES].sort());
    expect(Object.keys(REQUESTS).sort()).toEqual([...ADMIN_ROUTES].sort());
    for (const route of ADMIN_ROUTES) {
      expect(scopeAllows('full', route)).toBe(true);
      expect(scopeAllows('judge', route)).toBe(EXPECTED[route].judge);
      expect(scopeAllows('read', route)).toBe(EXPECTED[route].read);
    }
    // 許可の一覧に載っているのは、この 5 つだけ。
    expect(SCOPED_ROUTE_PERMISSIONS).toEqual({
      'pipeline.sideJudgements.pending': ['judge'],
      'pipeline.sideJudgement.record': ['judge'],
      'pipeline.reconciliations.stats': ['read'],
      'pipeline.jobs.list': ['read'],
      'factory.signals': ['read'],
    });
  });

  it('許可の一覧に書いていない入口は、全権限だけが通る', () => {
    const unlisted = 'pipeline.jobs.update' satisfies AdminRoute;
    expect(SCOPED_ROUTE_PERMISSIONS[unlisted]).toBeUndefined();
    expect(scopeAllows('full', unlisted)).toBe(true);
    expect(scopeAllows('judge', unlisted)).toBe(false);
    expect(scopeAllows('read', unlisted)).toBe(false);
  });

  it('HTTP で、入口 × トークンの組み合わせを固定する。拒否はサービスを呼ばない', async () => {
    const { baseUrl, services } = await start({ judge: JUDGE, read: READ });
    for (const route of ADMIN_ROUTES) {
      for (const [token, expectedStatus] of [
        [null, 401],
        [UNKNOWN, 401],
      ] as const) {
        const before = totalCalls(services);
        expect({
          route,
          token,
          status: await call(baseUrl, route, token),
        }).toEqual({ route, token, status: expectedStatus });
        expect({ route, calls: totalCalls(services) - before }).toEqual({
          route,
          calls: 0,
        });
      }
      for (const [scope, token] of [
        ['judge', JUDGE],
        ['read', READ],
      ] as const) {
        const before = totalCalls(services);
        const status = await call(baseUrl, route, token);
        if (EXPECTED[route][scope]) {
          expect({ route, scope, denied: [401, 403].includes(status) }).toEqual(
            { route, scope, denied: false },
          );
          expect(totalCalls(services)).toBeGreaterThan(before);
        } else {
          expect({ route, scope, status }).toEqual({
            route,
            scope,
            status: 403,
          });
          expect({
            route,
            scope,
            calls: totalCalls(services) - before,
          }).toEqual({ route, scope, calls: 0 });
        }
      }
      const status = await call(baseUrl, route, FULL);
      expect({ route, denied: [401, 403].includes(status) }).toEqual({
        route,
        denied: false,
      });
    }
  });

  it('権限を絞ったトークンを設定しなければ、いまと同じく全権限のトークンだけが通る', async () => {
    const { baseUrl, services } = await start(undefined);
    for (const route of ADMIN_ROUTES) {
      for (const token of [JUDGE, READ]) {
        const before = totalCalls(services);
        expect({ route, status: await call(baseUrl, route, token) }).toEqual({
          route,
          status: 401,
        });
        expect(totalCalls(services)).toBe(before);
      }
      const status = await call(baseUrl, route, FULL);
      expect([401, 403]).not.toContain(status);
    }
  });
});

describe('トークンの読み込み', () => {
  it('空の変数は、その権限のトークンが存在しない扱いにする', () => {
    expect(scopedAdminTokensFromEnvironment({}, FULL)).toEqual({});
    expect(
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: '', ADMIN_PIPELINE_READ_TOKEN: '' },
        FULL,
      ),
    ).toEqual({});
    expect(scopedAdminTokensFromEnvironment({}, undefined)).toEqual({});
    expect(
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: JUDGE, ADMIN_PIPELINE_READ_TOKEN: READ },
        FULL,
      ),
    ).toEqual({ judge: JUDGE, read: READ });
  });

  it('短い値・重複・全権限のトークンなしは、値を出さずに起動を止める', () => {
    const short = 'short-secret-value';
    expect(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: short },
        FULL,
      ),
    ).toThrow(/^ADMIN_PIPELINE_JUDGE_TOKEN must be at least 32 characters$/u);
    expect(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_READ_TOKEN: FULL },
        FULL,
      ),
    ).toThrow(/must all differ/u);
    expect(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: JUDGE, ADMIN_PIPELINE_READ_TOKEN: JUDGE },
        FULL,
      ),
    ).toThrow(/must all differ/u);
    expect(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: JUDGE },
        undefined,
      ),
    ).toThrow(/require ADMIN_PIPELINE_TOKEN/u);
    const thrown = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error('expected to throw');
    };
    const shortMessage = thrown(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: short },
        FULL,
      ),
    );
    expect(shortMessage).not.toContain(short);
    expect(shortMessage).not.toContain(FULL);
    const duplicateMessage = thrown(() =>
      scopedAdminTokensFromEnvironment(
        { ADMIN_PIPELINE_JUDGE_TOKEN: JUDGE, ADMIN_PIPELINE_READ_TOKEN: FULL },
        FULL,
      ),
    );
    expect(duplicateMessage).not.toContain(FULL);
    expect(duplicateMessage).not.toContain(JUDGE);
  });

  it('権限は、一致したトークンの種類で決まる', () => {
    const scoped = { judge: JUDGE, read: READ };
    expect(resolveAdminTokenScope(FULL, FULL, scoped)).toBe('full');
    expect(resolveAdminTokenScope(JUDGE, FULL, scoped)).toBe('judge');
    expect(resolveAdminTokenScope(READ, FULL, scoped)).toBe('read');
    expect(resolveAdminTokenScope(UNKNOWN, FULL, scoped)).toBeNull();
    expect(resolveAdminTokenScope(null, FULL, scoped)).toBeNull();
    expect(resolveAdminTokenScope(JUDGE, FULL)).toBeNull();
  });
});
