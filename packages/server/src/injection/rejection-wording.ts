import {
  detectionBlockingLayer,
  type DetectionResult,
  type StaticAnalysisResult,
} from './detector.js';

/**
 * 注入検査で遮断された提案を却下で確定するとき、提案者に見せる「見送りの理由」。
 * 文面は開発者が決めたもの (docs/specs/2026-12-01-injection-block-wording.md §2)。
 */
export const INJECTION_REJECTION_WORDING = {
  /** L2: URL・コードブロック・長い英数字の列 (L3 は問題なし)。 */
  format:
    'URL・コード・長い英数字の列は、提案に入れられません。文章だけに直して再提案できます。',
  /** L3 = suspicious、または injection だが証拠を本文で確認できない。 */
  rephrase: 'この提案は受け付けられませんでした。表現を変えて再提案できます。',
  /** L0: 見えない文字が残っている、長すぎる。 */
  retype: 'この提案は受け付けられませんでした。入力し直して再提案できます。',
  /** block_card (L1 hard、または証拠のある injection)。遮断の根拠は出さない。 */
  safety: '安全上の理由により、この提案は受け付けられませんでした。',
} as const;

export type InjectionRejectionWordingKey =
  keyof typeof INJECTION_REJECTION_WORDING;

/**
 * 遮断の結果から文面の区分を選ぶ。カードを出す遮断は層によらず `safety`。
 * 軽い遮断は finalizeDetection と同じ順 (detectionBlockingLayer) で最初に当たった
 * 層で分ける。層を取り出せないとき (到達しない想定) は `safety` に倒す。
 */
export function injectionRejectionWordingKey(
  finalVerdict: DetectionResult['finalVerdict'],
  layers: StaticAnalysisResult['layers'] | null,
  llm: { verdict: string; evidenceVerified: boolean } | null,
): InjectionRejectionWordingKey {
  if (finalVerdict !== 'block_soft' || !layers) return 'safety';
  switch (detectionBlockingLayer(layers, llm)) {
    case 'layer0':
      return 'retype';
    case 'llm_injection_unverified':
    case 'llm_suspicious':
      return 'rephrase';
    case 'layer2':
      return 'format';
    default:
      return 'safety';
  }
}
