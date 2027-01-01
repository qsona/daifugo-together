import {
  confirmationRequest,
  type ConfirmationCommand,
} from './confirmation.js';
import { errorKind } from './factory-errors.js';
import {
  adminClientFromEnv,
  checkArguments,
  inboxDirFrom,
  InboxClient,
  optionValue,
  settleAnswer,
  type ConfirmationListItem,
  type FactoryAdminClient,
  type FetchLike,
} from './factory-io.js';
import {
  matchesReference,
  planJudgementRequest,
  planSingleJudgementRequest,
  reconciliationIdFrom,
  singleReferenceFrom,
  type JudgementRequestPlan,
} from './factory-request.js';

/**
 * factory:confirm — 開発者が確認の窓口で答えた審査の依頼を、確定の操作 1 回に移す。
 *
 * 次のときは、何もせずに `NOOP <理由>` を返す。
 * - 依頼がこの種類でない、照合の印 (ref) がない
 * - 答えがない、文章だけの答え、`proceed` (拡張は設計側のセッションが扱う)
 * - 照合が見つからない、提案がもう審査待ちでない、依頼が指す照合がもう最新でない
 * - 答えの選択肢が、いまの照合では実行できない
 * - サーバーが、すでに確定済み・古い判定として断った
 *
 * 確定の操作は、依頼が指す照合の id (Codex の検査・判定) で送るので、サーバーの
 * 「最新の判定でなければ断る」検査がそのまま効く。二度目の実行は、提案がもう
 * 審査待ちでないので NOOP になる。
 *
 * 確定できたら、依頼に「処理した」の時刻を付ける。NOOP の答えには付けない (確定済みと
 * サーバーが答えたときを除く)。残った答えは、1 時間後に「止まっている」に出る。
 *
 * Claude だけの審査 (G-121) の依頼は、照合ではなく確定を待つ記録を指す
 * (`check:<検査の番号>`、`judgement:<判定の番号>`)。その記録がまだ確定を待つ一覧に
 * あるときだけ、同じ計算で選択肢を決めて確定する。
 */

export const JUDGEMENT_REQUEST_KINDS = [
  'judgement-confirm',
  'judgement-mismatch',
  'extension-review',
] as const;

export interface FactoryConfirmIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  admin?: FactoryAdminClient;
  inbox?: InboxClient;
}

const VALUE_OPTIONS = ['--request', '--inbox-dir'];

/** 開発者の確定であることがわかる actor (`factory:` はサーバーが予約している)。 */
export function confirmationActor(requestId: string): string {
  return `developer:review-inbox:${requestId}`;
}

export async function runFactoryConfirm(
  argv: readonly string[],
  io: FactoryConfirmIo,
): Promise<number> {
  const noop = (reason: string) => {
    io.stdout(`NOOP ${reason}\n`);
    return 0;
  };
  try {
    checkArguments(argv, VALUE_OPTIONS, []);
    const requestId = optionValue(argv, '--request');
    if (!requestId) {
      io.stderr('ERROR usage-request\n');
      return 1;
    }
    const inbox =
      io.inbox ?? new InboxClient({ dir: inboxDirFrom(argv, io.env) });
    const admin = io.admin ?? adminClientFromEnv(io.env, io.fetch);
    const request = await inbox.show(requestId);
    if (
      !(JUDGEMENT_REQUEST_KINDS as readonly string[]).includes(request.kind)
    ) {
      return noop('not-a-judgement-request');
    }
    const reconciliationId = reconciliationIdFrom(request.ref);
    const single = singleReferenceFrom(request.ref);
    if (reconciliationId === null && single === null) {
      return noop('no-reference');
    }
    if (request.status !== 'answered') return noop('not-answered');
    const choice = request.answerChoice;
    if (choice === null || choice === undefined)
      return noop('text-only-answer');
    if (choice === 'proceed') return noop('proceed-is-handled-by-design');
    let plan: JudgementRequestPlan;
    if (single !== null) {
      const item = (await admin.screening()).find(
        (candidate): candidate is ConfirmationListItem =>
          candidate.stage === 'confirmation' &&
          matchesReference(candidate, single),
      );
      // 提案がもう審査待ちでない、確定済み、審査がやり直された。
      if (!item) return noop('not-pending');
      plan = planSingleJudgementRequest(item);
      if (plan.kind !== request.kind) return noop('stale-judgement');
    } else {
      const detail = await admin.reconciliation(reconciliationId!);
      // id で引けない古い版のサーバーは、別の照合を返しうる。番号が違えば何もしない。
      if (!detail || detail.reconciliation.id !== reconciliationId) {
        return noop('reconciliation-missing');
      }
      if (typeof detail.current !== 'boolean') {
        io.stderr('ERROR server-without-current\n');
        return 1;
      }
      if (detail.proposal?.status !== 'screening') return noop('not-screening');
      if (detail.current !== true) return noop('stale-reconciliation');
      plan = planJudgementRequest(detail);
      if (plan.kind !== request.kind) return noop('stale-reconciliation');
    }
    const option = plan.options.find(
      (candidate) => candidate.choice === choice,
    );
    if (!option?.command) return noop('choice-not-executable');
    const command = {
      ...option.command,
      actor: confirmationActor(requestId),
    } as ConfirmationCommand;
    const status = await admin.confirm(confirmationRequest(command));
    if (status === 'confirmed') {
      io.stdout(`CONFIRMED ${requestId} ${command.action}\n`);
      await settleAnswer(inbox, requestId, io);
      return 0;
    }
    if (status === 'already_confirmed') {
      await settleAnswer(inbox, requestId, io);
      return noop('already-confirmed');
    }
    if (status === 'conflict') return noop('server-conflict');
    if (status === 'not_found') return noop('server-not-found');
    io.stderr(
      `ERROR confirm-${status === 'invalid' ? 'invalid' : 'unknown'}\n`,
    );
    return 1;
  } catch (error) {
    io.stderr(`ERROR ${errorKind(error)}\n`);
    return 1;
  }
}
