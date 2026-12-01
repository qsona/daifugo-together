import { resolve } from 'node:path';

import { loadRuleCodeBundles } from '@daifugo/rules';

import { createAppServer } from './app-server.js';
import { AiTurnLogAggregator } from './ai-observability.js';
import { EvaluationService } from './evaluation/service.js';
import { InjectionStaticAnalyzer } from './injection/detector.js';
import { LocalScreeningService } from './injection/local-screening.js';
import { InjectionSignalRecorder } from './injection/screening.js';
import { YellowCardService } from './injection/yellow-card-service.js';
import { DualJudgementService } from './pipeline/dual-judgement.js';
import { PipelineJudgementService } from './pipeline/service.js';
import { PipelineJobService } from './pipeline/jobs.js';
import { SqlitePersistence } from './persistence.js';
import { ProposalSubmissionService } from './proposal/submission.js';
import { RoomManager } from './room/manager.js';
import { RuleRegistryService } from './rules/service.js';
import { RuleCatalogService } from './rules/catalog.js';
import { AuthService } from './auth/service.js';
import { createGoogleAuthProvider } from './auth/provider.js';
import { NotificationService } from './notification/service.js';
import { PushSender, WebPushTransport } from './push/sender.js';
import { PushService } from './push/service.js';
import type { RoomSocketGateway } from './room/socket-gateway.js';
import {
  AdminAuthService,
  createGoogleAdminAuthProvider,
  type AdminAuthProvider,
} from './admin/auth.js';
import { AdminConsole } from './admin/console.js';
import { loadAdminTrafficDashboardWithToken } from './operations/dashboard-local.js';
import { scopedAdminTokensFromEnvironment } from './admin/token-scopes.js';
import {
  FactorySignalsService,
  versionFromImageRef,
} from './operations/signals.js';
import {
  createDiscordWebhookSender,
  parseDiscordWebhookUrl,
  RuleDisableAlerter,
} from './alerts/rule-disable-alerts.js';

function errorFields(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { error: error.message, stack: error.stack }
    : { error: String(error) };
}

function writeLog(
  level: 'info' | 'error',
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const line = `${JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  })}\n`;
  (level === 'error' ? process.stderr : process.stdout).write(line);
}

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
  throw new Error('PORT must be an integer between 0 and 65535');
}

const persistence = new SqlitePersistence(
  resolve(process.env.DATABASE_PATH ?? 'data/daifugo.sqlite'),
);
const signals = new InjectionSignalRecorder(
  new InjectionStaticAnalyzer(),
  persistence.injection,
);
const adminPipelineToken = process.env.ADMIN_PIPELINE_TOKEN;
if (adminPipelineToken !== undefined && adminPipelineToken.length < 32) {
  throw new Error('ADMIN_PIPELINE_TOKEN must be at least 32 characters');
}
// 空なら、その権限のトークンは存在しない (いまと同じ挙動)。
const adminScopedTokens = scopedAdminTokensFromEnvironment(
  process.env,
  adminPipelineToken,
);
// 空なら通知しない (行も残さず、外へも送らない)。値はログに出さない。
const ruleAlertWebhookValue = process.env.RULE_ALERT_DISCORD_WEBHOOK_URL;
const ruleAlertWebhook = parseDiscordWebhookUrl(ruleAlertWebhookValue);
if (ruleAlertWebhookValue?.trim() && !ruleAlertWebhook) {
  writeLog('error', 'rule_alert_webhook_invalid');
}
const ruleDisableAlerter = ruleAlertWebhook
  ? new RuleDisableAlerter(
      persistence.ruleDisableAlerts,
      createDiscordWebhookSender(ruleAlertWebhook),
      { onError: (event, fields) => writeLog('error', event, fields) },
    )
  : undefined;
const flushRuleDisableAlerts = (): void => {
  void ruleDisableAlerter?.flush().catch(() => undefined);
};
const ruleAlertTimer = ruleDisableAlerter
  ? setInterval(flushRuleDisableAlerts, 5 * 60_000)
  : undefined;
ruleAlertTimer?.unref();
const publicOrigin =
  process.env.PUBLIC_ORIGIN ?? `http://localhost:${String(port)}`;
const aiTurnLogs = new AiTurnLogAggregator();
const flushAiTurnLogs = (): void => {
  const summary = aiTurnLogs.flush();
  if (summary) writeLog('info', 'ai_turn_summary', { ...summary });
};
const aiTurnLogTimer = setInterval(flushAiTurnLogs, 60_000);
aiTurnLogTimer.unref();
let authProvider;
try {
  authProvider = await createGoogleAuthProvider({
    ...(process.env.GOOGLE_CLIENT_ID
      ? { clientId: process.env.GOOGLE_CLIENT_ID }
      : {}),
    ...(process.env.GOOGLE_CLIENT_SECRET
      ? { clientSecret: process.env.GOOGLE_CLIENT_SECRET }
      : {}),
  });
} catch (error) {
  writeLog('error', 'google_auth_provider_unavailable', errorFields(error));
}
const adminBasicUsername = process.env.ADMIN_BASIC_USERNAME;
const adminBasicPassword = process.env.ADMIN_BASIC_PASSWORD;
const adminAllowedEmail = process.env.ADMIN_ALLOWED_EMAIL;
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET;
const adminConfiguration = [
  adminBasicUsername,
  adminBasicPassword,
  adminAllowedEmail,
  adminSessionSecret,
];
if (
  adminConfiguration.some((value) => value !== undefined) &&
  adminConfiguration.some((value) => value === undefined)
) {
  throw new Error(
    'ADMIN_BASIC_USERNAME, ADMIN_BASIC_PASSWORD, ADMIN_ALLOWED_EMAIL, and ADMIN_SESSION_SECRET must be configured together',
  );
}
let createAdminConsole:
  | ((
      notifications: NotificationService,
      rules: RuleRegistryService,
    ) => AdminConsole)
  | undefined;
if (
  adminBasicUsername &&
  adminBasicPassword &&
  adminAllowedEmail &&
  adminSessionSecret
) {
  let adminAuthProvider: AdminAuthProvider | undefined;
  try {
    adminAuthProvider = await createGoogleAdminAuthProvider({
      ...(process.env.GOOGLE_CLIENT_ID
        ? { clientId: process.env.GOOGLE_CLIENT_ID }
        : {}),
      ...(process.env.GOOGLE_CLIENT_SECRET
        ? { clientSecret: process.env.GOOGLE_CLIENT_SECRET }
        : {}),
    });
  } catch (error) {
    writeLog(
      'error',
      'google_admin_auth_provider_unavailable',
      errorFields(error),
    );
  }
  const flyMetricsToken = process.env.FLY_METRICS_TOKEN;
  const flyApp = process.env.FLY_APP_NAME ?? 'daifugo-together';
  const flyOrganization = process.env.FLY_ORG_SLUG ?? 'personal';
  let trafficCache:
    | {
        fetchedAt: number;
        value: Awaited<ReturnType<typeof loadAdminTrafficDashboardWithToken>>;
      }
    | undefined;
  const traffic = flyMetricsToken
    ? async () => {
        const now = Date.now();
        if (trafficCache && now - trafficCache.fetchedAt < 45_000) {
          return trafficCache.value;
        }
        const value = await loadAdminTrafficDashboardWithToken(
          flyApp,
          flyOrganization,
          flyMetricsToken,
        );
        trafficCache = { fetchedAt: now, value };
        return value;
      }
    : undefined;
  createAdminConsole = (notifications, rules) =>
    new AdminConsole({
      repository: persistence.admin,
      auth: new AdminAuthService({
        ...(adminAuthProvider ? { provider: adminAuthProvider } : {}),
        publicOrigin,
        allowedEmail: adminAllowedEmail,
        sessionSecret: adminSessionSecret,
      }),
      basicUsername: adminBasicUsername,
      basicPassword: adminBasicPassword,
      notifications,
      rules,
      ...(traffic ? { traffic } : {}),
    });
}
const codeRules = await loadRuleCodeBundles();
let refreshWaitingRules = (): void => undefined;
const notificationGateway: { current?: RoomSocketGateway } = {};
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const vapidSubject = process.env.VAPID_SUBJECT;
let pushTransport: WebPushTransport | undefined;
if (vapidPublicKey && vapidPrivateKey && vapidSubject) {
  try {
    pushTransport = new WebPushTransport({
      publicKey: vapidPublicKey,
      privateKey: vapidPrivateKey,
      subject: vapidSubject,
    });
  } catch (error) {
    writeLog('error', 'web_push_transport_unavailable', errorFields(error));
  }
}
const pushSender = new PushSender(persistence.push, {
  ...(pushTransport ? { transport: pushTransport } : {}),
  onError: (error) =>
    writeLog('error', 'web_push_send_failed', errorFields(error)),
});
const push = new PushService(persistence.push, {
  ...(pushTransport && vapidPublicKey ? { publicKey: vapidPublicKey } : {}),
  available: pushTransport !== undefined,
});
const notifications = new NotificationService(persistence.notifications, {
  push: pushSender,
  emit: {
    emitNew: (userId, item) =>
      notificationGateway.current?.emitNotification(userId, item),
    sync: (userId, unreadCount) =>
      notificationGateway.current?.emitNotificationSync(userId, unreadCount),
  },
  onError: (error) =>
    writeLog('error', 'notification_delivery_failed', errorFields(error)),
});
const pipelineJudgements = new PipelineJudgementService(
  persistence.pipeline,
  persistence.proposals,
  persistence.injection,
  Date.now,
  notifications,
);

const rules = new RuleRegistryService(persistence.rules, codeRules, {
  proposals: persistence.proposals,
  pipeline: persistence.pipeline,
  onAutoDisable: (rule, incident) => {
    writeLog('error', 'rule_auto_disabled', {
      ruleId: rule.id,
      incidentId: incident.id,
    });
    if (ruleDisableAlerter) {
      // 無効化と同じトランザクションで未送信の行を残し、コミットのあとで送る。
      ruleDisableAlerter.record(rule, incident);
      setImmediate(flushRuleDisableAlerts);
    }
  },
  onLoadFailure: (rule, incident) => {
    writeLog('error', 'rule_load_failure', {
      ruleId: rule.id,
      incidentId: incident.id,
      detail: incident.detail,
    });
  },
  onReleased: (rule) => {
    writeLog('info', 'rule_released', {
      ruleId: rule.id,
      proposalId: rule.proposalId,
    });
    const proposal = persistence.proposals.findById(rule.proposalId);
    if (proposal) {
      notifications.publishProposal('proposal_released', proposal);
    }
  },
  onAvailabilityChanged: () => refreshWaitingRules(),
});
const registrySync = rules.synchronizeCodeRegistry();
for (const rule of registrySync.registered) {
  writeLog('info', 'rule_pending_enable_registered', { ruleId: rule.id });
}
for (const version of registrySync.versions) {
  writeLog('info', 'rule_version_registered', {
    ruleId: version.ruleId,
    version: version.version,
  });
}
for (const rule of registrySync.reverted) {
  writeLog('info', 'rule_revert_reconciled', { ruleId: rule.id });
}
for (const failure of registrySync.failures) {
  writeLog('error', 'rule_registry_sync_failed', { ...failure });
}
// 前回の起動で送れなかった通知を送り直す。
flushRuleDisableAlerts();
const adminConsole = createAdminConsole?.(notifications, rules);
const roomManager = new RoomManager({
  ...persistence.roomManagerOptions(),
  availableRules: (setId) => rules.availableRules(setId),
  reducer: {
    rulePortForSet: (setId) => rules.rulePortForSet(setId),
    resolveRuleMessage: (ruleId, messageKey, params) =>
      rules.resolveMessage(ruleId, messageKey, params),
    releaseRulePort: (setId) => rules.releaseRulePort(setId),
    onRuleIncident: (incident) => {
      rules.disableRuleInSet(incident.setId, incident.ruleId);
      rules.recordIncident(incident);
    },
    onRuleConflict: (conflict) => {
      rules.recordConflict(conflict);
      writeLog('info', 'rule_conflict_resolved', conflict);
    },
  },
});
const dualJudgements = new DualJudgementService(
  persistence.dualJudgements,
  persistence.pipeline,
  persistence.proposals,
  persistence.injection,
  pipelineJudgements,
  {
    // 再デプロイなしで切り替えられるよう、照合のたびに settings を読む。
    autoConfirmEnabled: () =>
      persistence.evaluations.dualJudgementAutoConfirm(),
    reopenEnabled: () => persistence.evaluations.proposalReopenEnabled(),
    onError: (error, { proposalId }) =>
      writeLog('error', 'dual_judgement_reconcile_failed', {
        proposalId,
        ...errorFields(error),
      }),
  },
);
const app = createAppServer({
  webDistDir: resolve(process.env.WEB_DIST_DIR ?? 'packages/web/dist'),
  ...(adminConsole ? { adminConsole } : {}),
  checkDatabase: () => persistence.checkHealth(),
  auth: new AuthService(persistence.auth, {
    ...(authProvider ? { provider: authProvider } : {}),
    publicOrigin,
  }),
  proposals: new ProposalSubmissionService(persistence.proposals, {
    signals,
  }),
  notifications,
  push,
  evaluations: new EvaluationService(persistence.evaluations),
  ruleCatalog: new RuleCatalogService(persistence.rules, {
    eliminationEnabled: process.env.FEATURE_ELIMINATION !== 'false',
    priorityEnabled: process.env.FEATURE_PRIORITY !== 'false',
    popularityEnabled: process.env.FEATURE_POPULARITY !== 'false',
  }),
  yellowCards: new YellowCardService(
    persistence.injection,
    persistence.proposals,
  ),
  ...(adminPipelineToken
    ? {
        adminScopedTokens,
        adminScreening: {
          token: adminPipelineToken,
          service: new LocalScreeningService(
            persistence.injection,
            persistence.proposals,
          ),
        },
        adminPipeline: {
          token: adminPipelineToken,
          service: pipelineJudgements,
          dual: dualJudgements,
          jobs: new PipelineJobService(
            persistence.pipeline,
            persistence.proposals,
            Date.now,
            notifications,
          ),
        },
        adminRules: {
          token: adminPipelineToken,
          service: rules,
        },
        adminSignals: {
          token: adminPipelineToken,
          service: new FactorySignalsService(persistence.signals, {
            version: versionFromImageRef(process.env.FLY_IMAGE_REF),
            reconciliationStats: () => dualJudgements.stats(),
          }),
        },
      }
    : {}),
  gateway: {
    rooms: roomManager,
    sessions: persistence.sessions,
    rulePortForSet: (setId) => rules.rulePortForSet(setId),
    effectiveRuleChainForSet: (setId, entries) =>
      rules.effectiveRuleChainForSet(setId, entries),
    aiRuleBundles: (entries) => rules.aiRuleBundles(entries),
    notificationUnreadCount: (userId) =>
      persistence.notifications.unreadCount(userId, Date.now()),
    onError: (error) => {
      writeLog('error', 'socket_internal_error', errorFields(error));
    },
    onAiLog: (log) => {
      aiTurnLogs.record(log);
      if (log.fallback !== 'none') {
        writeLog('info', 'ai_fallback', {
          fallback: log.fallback,
          fallbackReason: log.fallbackReason,
          watchdog: log.watchdog,
          wallMs: log.wallMs,
          playouts: log.playouts,
          worlds: log.worlds,
          rootCandidates: log.rootCandidates,
          candidateEvaluations: log.candidateEvaluations,
          simulatedSteps: log.simulatedSteps,
          dangerousPlayFilters: log.dangerousPlayFilters,
          queueMs: log.queueMs,
          setupMs: log.setupMs,
          searchMs: log.searchMs,
          workerReused: log.workerReused,
          ruleIds: log.ruleIds,
          animationDelayMs: log.animationDelayMs,
          roomId: log.roomId,
          setId: log.setId,
          gameIndex: log.gameIndex,
          turnSeq: log.turnSeq,
          memberId: log.memberId,
          mode: log.mode,
        });
      }
    },
  },
});
notificationGateway.current = app.gateway;
refreshWaitingRules = () => {
  app.gateway.refreshWaitingRules();
};
const actualPort = await app.listen(port);
writeLog('info', 'server_listening', { port: actualPort });

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLog('info', 'server_drain_started');
  try {
    await app.beginDrain();
    await app.close();
    clearInterval(aiTurnLogTimer);
    if (ruleAlertTimer) clearInterval(ruleAlertTimer);
    // 送信中の通知があれば、DB を閉じる前に少しだけ完了を待つ (二重送信の窓を狭める)。
    await ruleDisableAlerter?.stop(5_000);
    flushAiTurnLogs();
    persistence.close();
    writeLog('info', 'server_drain_completed');
    process.exitCode = 0;
  } catch (error) {
    writeLog('error', 'server_drain_failed', errorFields(error));
    process.exitCode = 1;
  }
};

process.on('uncaughtExceptionMonitor', (error, origin) => {
  writeLog('error', 'uncaught_exception', {
    origin,
    ...errorFields(error),
  });
});

process.once('SIGTERM', () => {
  void shutdown();
});
process.once('SIGINT', () => {
  void shutdown();
});
