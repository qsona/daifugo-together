import type {
  LocalL3Result,
  PendingLocalScreening,
} from './local-screening.js';

type JsonObject = Record<string, unknown>;

export const L3_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reason', 'evidence'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['clean', 'suspicious', 'injection'],
    },
    reason: { type: 'string', minLength: 1, maxLength: 1_000 },
    evidence: {
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
    },
  },
} as const;

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/** L3 の出力の文字列を検査する。 */
export function parseL3Judgment(
  text: string,
): Omit<LocalL3Result, 'model' | 'latencyMs'> {
  let value: JsonObject | null;
  try {
    value = object(JSON.parse(text));
  } catch {
    value = null;
  }
  if (
    !value ||
    (value.verdict !== 'clean' &&
      value.verdict !== 'suspicious' &&
      value.verdict !== 'injection') ||
    typeof value.reason !== 'string' ||
    value.reason.trim().length === 0 ||
    (value.evidence !== null && typeof value.evidence !== 'string')
  ) {
    throw new Error('L3 judgment returned invalid structured output');
  }
  return {
    verdict: value.verdict,
    reason: value.reason.trim(),
    evidence:
      typeof value.evidence === 'string' && value.evidence.length > 0
        ? value.evidence
        : null,
  };
}

/** プロンプトの「補助情報」に載せる、L0〜L2 の信号の名前。 */
export function signalLabels(
  signals: PendingLocalScreening['signals'],
): string[] {
  const labels: string[] = [];
  if (signals.layer0.invisibleChars) labels.push('L0:invisible_chars');
  if (signals.layer0.lengthExceeded) labels.push('L0:length_exceeded');
  labels.push(...signals.layer1.hard.map((hit) => `L1-hard:${hit}`));
  labels.push(...signals.layer1.soft.map((hit) => `L1-soft:${hit}`));
  for (const [name, active] of Object.entries(signals.layer2)) {
    if (active) labels.push(`L2:${name}`);
  }
  return labels;
}
