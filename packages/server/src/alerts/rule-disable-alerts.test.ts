import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SqlitePersistence } from '../persistence.js';
import { incidentHook } from '../rules/repository.js';
import { proposalContentHash } from '../proposal/repository.js';
import {
  type CodeRuleRegistration,
  RuleRegistryService,
} from '../rules/service.js';
import {
  createDiscordWebhookSender,
  DISCORD_SUPPRESS_EMBEDS,
  escapeDiscordMarkdown,
  parseDiscordWebhookUrl,
  RuleAlertSendError,
  RuleDisableAlerter,
  ruleDisableAlertMessage,
  type RuleDisableAlertSender,
  type StoredRuleDisableAlert,
} from './rule-disable-alerts.js';

const instances: SqlitePersistence[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const instance of instances.splice(0)) instance.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
});

function codeRule(ruleId: string, name: string): CodeRuleRegistration {
  return {
    module: {
      meta: {
        ruleId,
        name,
        description: `${name}の説明`,
        kind: 'original',
        proposalId: `proposal-${ruleId}`,
        contractVersion: 1,
        messages: {},
      },
      hooks: {},
    },
    bundleHash: 'b'.repeat(64),
    moduleUrl: `file:///rules/${ruleId}.js`,
    slug: ruleId.replace(/^r\d{4,}-/u, ''),
    version: 1,
  };
}

function open(path = ':memory:'): SqlitePersistence {
  const persistence = new SqlitePersistence(path, {
    createUserId: () => 'alert-author',
    createToken: () => 'alert-author-token-0001',
  });
  instances.push(persistence);
  return persistence;
}

function registerRule(
  persistence: SqlitePersistence,
  id: string,
  name: string,
): void {
  const session = persistence.sessions.resolve(undefined);
  const proposal = {
    kind: 'original' as const,
    prefectureCode: null,
    name,
    body: `${name}の提案本文`,
  };
  persistence.proposals.create({
    authorId: session.userId,
    proposal,
    contentHash: proposalContentHash(proposal),
    now: 1_000,
    id: `proposal-${id}`,
    commitSignals: () => undefined,
  });
  persistence.rules.register({
    id,
    slug: id,
    name,
    description: `${name}の説明`,
    kind: 'original',
    prefecture: null,
    proposalId: `proposal-${id}`,
    status: 'active',
    disabledReason: null,
    now: 1_000,
  });
}

/** bin.ts と同じつなぎ方: 無効化のトランザクションの中で record する。 */
function wire(
  persistence: SqlitePersistence,
  send: RuleDisableAlertSender,
  now: () => number,
) {
  const alerter = new RuleDisableAlerter(persistence.ruleDisableAlerts, send, {
    now,
  });
  const service = new RuleRegistryService(
    persistence.rules,
    [codeRule('r0001-a', 'ルールA')],
    {
      now,
      onAutoDisable: (rule, incident) => alerter.record(rule, incident),
    },
  );
  return { alerter, service };
}

function autoDisable(service: RuleRegistryService, firstSet = 1): void {
  for (let index = firstSet; index < firstSet + 3; index += 1) {
    service.recordIncident({
      ruleId: 'r0001-a',
      setId: `set-${String(index)}`,
      type: 'exception',
      detail: 'beforePlay: exception',
    });
  }
}

describe('自動無効化の通知', () => {
  it('自動無効化で 1 回だけ通知し、送信済みにする', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    const sent: StoredRuleDisableAlert[] = [];
    const now = 10_000;
    const { alerter, service } = wire(
      persistence,
      async (alert) => {
        sent.push(alert);
      },
      () => now,
    );
    autoDisable(service);
    // 無効になったあとの例外では、もう通知しない。
    service.recordIncident({
      ruleId: 'r0001-a',
      setId: 'set-4',
      type: 'exception',
      detail: 'after',
    });
    await alerter.flush();
    await alerter.flush();

    expect(persistence.rules.get('r0001-a')).toMatchObject({
      status: 'disabled',
      disabledReason: 'auto_incident',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      ruleId: 'r0001-a',
      ruleName: 'ルールA',
      incidentType: 'exception',
      incidentHook: 'beforePlay',
      incidentCount: 3,
      disabledAt: now,
    });
    expect(persistence.ruleDisableAlerts.pending()).toEqual([]);
    expect(persistence.ruleDisableAlerts.get(sent[0]!.id)).toMatchObject({
      status: 'sent',
      attempts: 1,
      sentAt: now,
    });
  });

  it('送信に失敗しても無効化は残り、未送信の記録からあとで送り直す', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    let fail = true;
    const send = vi.fn<RuleDisableAlertSender>(async () => {
      if (fail) throw new RuleAlertSendError('http_500');
    });
    const onError = vi.fn();
    const alerter = new RuleDisableAlerter(
      persistence.ruleDisableAlerts,
      send,
      {
        now: () => 10_000,
        onError,
      },
    );
    const service = new RuleRegistryService(
      persistence.rules,
      [codeRule('r0001-a', 'ルールA')],
      {
        now: () => 10_000,
        onAutoDisable: (rule, incident) => alerter.record(rule, incident),
      },
    );
    autoDisable(service);
    await alerter.flush();

    expect(persistence.rules.get('r0001-a')?.status).toBe('disabled');
    expect(persistence.ruleDisableAlerts.pending()).toMatchObject([
      { status: 'pending', attempts: 1, lastError: 'http_500' },
    ]);
    expect(onError).toHaveBeenCalledWith('rule_alert_send_failed', {
      alertId: expect.any(Number),
      ruleId: 'r0001-a',
      code: 'http_500',
      attempts: 1,
    });

    fail = false;
    await alerter.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(persistence.ruleDisableAlerts.pending()).toEqual([]);
  });

  it('記録の失敗は無効化を巻き戻さない', () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    const repository = persistence.ruleDisableAlerts;
    vi.spyOn(repository, 'enqueue').mockImplementation(() => {
      throw new Error('disk full');
    });
    const onError = vi.fn();
    const alerter = new RuleDisableAlerter(repository, async () => undefined, {
      onError,
    });
    const service = new RuleRegistryService(
      persistence.rules,
      [codeRule('r0001-a', 'ルールA')],
      {
        now: () => 10_000,
        onAutoDisable: (rule, incident) => alerter.record(rule, incident),
      },
    );
    autoDisable(service);
    expect(persistence.rules.get('r0001-a')).toMatchObject({
      status: 'disabled',
      disabledReason: 'auto_incident',
    });
    expect(onError).toHaveBeenCalledWith('rule_alert_enqueue_failed', {
      ruleId: 'r0001-a',
      error: 'Error',
    });
  });

  it('再起動をまたいでも、送信済みは送らず、未送信だけを送る', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'daifugo-alerts-'));
    directories.push(directory);
    const path = join(directory, 'db.sqlite');
    const first = open(path);
    registerRule(first, 'r0001-a', 'ルールA');
    const firstSend = vi.fn<RuleDisableAlertSender>(async () => undefined);
    const firstRun = wire(first, firstSend, () => 10_000);
    autoDisable(firstRun.service);
    await firstRun.alerter.flush();
    expect(firstSend).toHaveBeenCalledOnce();
    // 再び有効にして、もう一度自動で無効になる。こちらは送る前に止まった。
    expect(
      first.rules.transition({
        ruleId: 'r0001-a',
        expectedStatuses: ['disabled'],
        nextStatus: 'active',
        disabledReason: null,
        now: 15_000,
      }).changed,
    ).toBe(true);
    const secondWiring = wire(
      first,
      async () => {
        throw new RuleAlertSendError('network');
      },
      () => 20_000,
    );
    autoDisable(secondWiring.service, 10);
    await secondWiring.alerter.flush();
    first.close();
    instances.splice(instances.indexOf(first), 1);

    const restarted = open(path);
    const restartedSend = vi.fn<RuleDisableAlertSender>(async () => undefined);
    const alerter = new RuleDisableAlerter(
      restarted.ruleDisableAlerts,
      restartedSend,
    );
    await alerter.flush();
    expect(restartedSend).toHaveBeenCalledOnce();
    expect(restartedSend.mock.calls[0]![0]).toMatchObject({
      ruleId: 'r0001-a',
      disabledAt: 20_000,
      attempts: 1,
    });
  });

  it('開発者が手で無効にしたときは通知しない', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    const send = vi.fn<RuleDisableAlertSender>(async () => undefined);
    const { alerter, service } = wire(persistence, send, () => 10_000);
    expect(service.disable('r0001-a', { reason: 'manual' })).toMatchObject({
      status: 'updated',
      rule: { status: 'disabled', disabledReason: 'manual' },
    });
    await alerter.flush();
    expect(send).not.toHaveBeenCalled();
    expect(persistence.ruleDisableAlerts.pending()).toEqual([]);
  });

  it('送信を同時に 1 本だけ走らせ、同じ通知を重ねて送らない', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn<RuleDisableAlertSender>(async () => gate);
    const { alerter, service } = wire(persistence, send, () => 10_000);
    autoDisable(service);
    const first = alerter.flush();
    const second = alerter.flush();
    const third = alerter.flush();
    release();
    await Promise.all([first, second, third]);
    expect(send).toHaveBeenCalledOnce();
  });

  it('A-1: 停止のときは送信中の 1 件の完了を待って送信済みにし、新しい送信を始めない', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn<RuleDisableAlertSender>(async () => gate);
    let now = 10_000;
    const { alerter, service } = wire(persistence, send, () => now);
    autoDisable(service);
    const flushing = alerter.flush();
    const stopping = alerter.stop(5_000);
    release();
    await stopping;
    await flushing;
    expect(send).toHaveBeenCalledOnce();
    expect(persistence.ruleDisableAlerts.pending()).toEqual([]);

    // 停止のあとは送らない (未送信は次の起動で送る)。
    expect(
      persistence.rules.transition({
        ruleId: 'r0001-a',
        expectedStatuses: ['disabled'],
        nextStatus: 'active',
        disabledReason: null,
        now: 15_000,
      }).changed,
    ).toBe(true);
    now = 20_000;
    autoDisable(service, 10);
    await alerter.flush();
    expect(send).toHaveBeenCalledOnce();
    expect(persistence.ruleDisableAlerts.pending()).toHaveLength(1);
  });

  it('A-1: 送信が終わらなければ、待つ時間を過ぎたら停止を続ける', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    const send = vi.fn<RuleDisableAlertSender>(
      () => new Promise<void>(() => undefined),
    );
    const { alerter, service } = wire(persistence, send, () => 10_000);
    autoDisable(service);
    void alerter.flush();
    await alerter.stop(20);
    expect(persistence.ruleDisableAlerts.pending()).toHaveLength(1);
  });

  it('上限の回数まで失敗したら、送り直しをやめる', async () => {
    const persistence = open();
    registerRule(persistence, 'r0001-a', 'ルールA');
    const send = vi.fn<RuleDisableAlertSender>(async () => {
      throw new RuleAlertSendError('http_404');
    });
    const alerter = new RuleDisableAlerter(
      persistence.ruleDisableAlerts,
      send,
      {
        maxAttempts: 2,
      },
    );
    const service = new RuleRegistryService(
      persistence.rules,
      [codeRule('r0001-a', 'ルールA')],
      {
        now: () => 10_000,
        onAutoDisable: (rule, incident) => alerter.record(rule, incident),
      },
    );
    autoDisable(service);
    await alerter.flush();
    await alerter.flush();
    await alerter.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(persistence.ruleDisableAlerts.pending()).toEqual([]);
  });
});

function sampleAlert(
  overrides: Partial<StoredRuleDisableAlert> = {},
): StoredRuleDisableAlert {
  return {
    id: 1,
    ruleId: 'r0001-a',
    ruleName: 'ルールA',
    incidentId: 1,
    incidentType: 'exception',
    incidentHook: 'beforePlay',
    incidentCount: 3,
    disabledAt: 0,
    status: 'pending',
    attempts: 0,
    lastError: null,
    sentAt: null,
    createdAt: 0,
    ...overrides,
  };
}

describe('Discord の webhook', () => {
  it('例外の詳細は、フックの名前だけを残す (効果の中身は外へ出さない)', () => {
    expect(incidentHook('beforePlay: exception')).toBe('beforePlay');
    expect(incidentHook('afterPlay: {"reason":"seat-p1","cards":["S1"]}')).toBe(
      'afterPlay',
    );
    expect(incidentHook('active rule release state does not match: x/y')).toBe(
      null,
    );
    expect(incidentHook(null)).toBeNull();
  });

  it('空や Discord 以外の URL は通知先にしない', () => {
    expect(parseDiscordWebhookUrl(undefined)).toBeNull();
    expect(parseDiscordWebhookUrl('')).toBeNull();
    expect(parseDiscordWebhookUrl('   ')).toBeNull();
    expect(parseDiscordWebhookUrl('not a url')).toBeNull();
    expect(
      parseDiscordWebhookUrl('http://discord.com/api/webhooks/1/x'),
    ).toBeNull();
    expect(
      parseDiscordWebhookUrl('https://example.com/api/webhooks/1/x'),
    ).toBeNull();
    expect(parseDiscordWebhookUrl('https://discord.com/channels/1')).toBeNull();
    // M-4: 利用者情報つきと、既定以外のポートは受けない。
    expect(
      parseDiscordWebhookUrl('https://user:pw@discord.com/api/webhooks/1/x'),
    ).toBeNull();
    expect(
      parseDiscordWebhookUrl('https://user@discord.com/api/webhooks/1/x'),
    ).toBeNull();
    expect(
      parseDiscordWebhookUrl('https://discord.com:8443/api/webhooks/1/x'),
    ).toBeNull();
    expect(
      parseDiscordWebhookUrl('https://discord.com:443/api/webhooks/1/x')
        ?.hostname,
    ).toBe('discord.com');
    expect(
      parseDiscordWebhookUrl('https://discord.com/api/webhooks/1/x')?.hostname,
    ).toBe('discord.com');
  });

  it('M-4: 転送 (302) を追わず、1 回の送信を 1 リクエストに保つ', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.statusCode = 302;
      response.setHeader('location', request.url ?? '/');
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address() as AddressInfo;
      const send = createDiscordWebhookSender(
        new URL(`http://127.0.0.1:${String(address.port)}/api/webhooks/1/x`),
      );
      await expect(send(sampleAlert())).rejects.toMatchObject({
        code: 'network',
      });
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 204 }),
    );
    await createDiscordWebhookSender(
      new URL('https://discord.com/api/webhooks/1/x'),
      { fetch: fetchMock },
    )(sampleAlert());
    expect(fetchMock.mock.calls[0]![1]?.redirect).toBe('error');
  });

  it('M-3: ルールの名前の Markdown を無害にし、リンクの埋め込みを出さない', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 204 }),
    );
    const send = createDiscordWebhookSender(
      new URL('https://discord.com/api/webhooks/1/x'),
      { fetch: fetchMock },
    );
    const hostile =
      '**太字** [押して](https://evil.example) ||ネタ|| <@123> <:e:1> # 見出し https://x.example ~~消~~ _斜_\n> 引用';
    await send(sampleAlert({ ruleName: hostile }));
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as {
      content: string;
      flags: number;
    };
    expect(body.flags).toBe(DISCORD_SUPPRESS_EMBEDS);
    const nameLine = body.content
      .split('\n')
      .find((line) => line.startsWith('ルール:'))!;
    // 記号はすべてバックスラッシュつきで、改行は空白になる (1 行に収まる)。
    for (const unescaped of [
      /(?<!\\)\*\*/u,
      /(?<!\\)\[/u,
      /(?<!\\)\(/u,
      /(?<!\\)\|\|/u,
      /(?<!\\)</u,
      /(?<!\\)#/u,
      /https(?<!\\):/u,
      /(?<!\\)~~/u,
      /(?<!\\)_/u,
      /(?<!\\)>/u,
    ]) {
      expect({
        pattern: String(unescaped),
        hit: unescaped.test(nameLine),
      }).toEqual({ pattern: String(unescaped), hit: false });
    }
    expect(body.content.split('\n')).toHaveLength(5);
    expect(escapeDiscordMarkdown('a*b')).toBe('a\\*b');
    expect(escapeDiscordMarkdown('[x](https://y)')).toBe(
      '\\[x\\]\\(https\\://y\\)',
    );
  });

  it('メンションを効かせず、利用者の情報を含まない本文を送る', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 204 }),
    );
    const send = createDiscordWebhookSender(
      new URL('https://discord.com/api/webhooks/1/test'),
      { fetch: fetchMock },
    );
    const alert: StoredRuleDisableAlert = {
      id: 1,
      ruleId: 'r0001-a',
      ruleName: '@everyone `8切り`',
      incidentId: 3,
      incidentType: 'exception',
      incidentHook: 'beforePlay',
      incidentCount: 3,
      disabledAt: Date.UTC(2026, 11, 1, 3, 4, 5),
      status: 'pending',
      attempts: 0,
      lastError: null,
      sentAt: null,
      createdAt: 0,
    };
    await send(alert);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as {
      content: string;
      allowed_mentions: unknown;
    };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).toBe(ruleDisableAlertMessage(alert));
    expect(body.content).toContain('r0001\\-a');
    expect(body.content).toContain('理由: 例外 (フック: beforePlay)');
    expect(body.content).toContain('例外の件数: 3');
    expect(body.content).toContain('2026-12-01 12:04:05 JST');
    expect(body.content).toContain('\\@everyone \\`8切り\\`');
  });

  it('失敗は固定の符号だけにして、URL を出さない', async () => {
    const url = new URL('https://discord.com/api/webhooks/1/secret-part');
    const failing = createDiscordWebhookSender(url, {
      fetch: async () => new Response(null, { status: 404 }),
    });
    const alert = {
      id: 1,
      ruleId: 'r',
      ruleName: 'n',
      incidentId: 1,
      incidentType: 'exception',
      incidentHook: null,
      incidentCount: 1,
      disabledAt: 0,
      status: 'pending',
      attempts: 0,
      lastError: null,
      sentAt: null,
      createdAt: 0,
    } satisfies StoredRuleDisableAlert;
    await expect(failing(alert)).rejects.toMatchObject({ code: 'http_404' });
    const offline = createDiscordWebhookSender(url, {
      fetch: async () => {
        throw new TypeError(`fetch failed ${url.href}`);
      },
    });
    const error = await offline(alert).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuleAlertSendError);
    expect((error as RuleAlertSendError).code).toBe('network');
    expect(String((error as Error).message)).not.toContain('secret-part');
  });
});
