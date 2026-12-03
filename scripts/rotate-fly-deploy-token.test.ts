import { describe, expect, it } from 'vitest';
import {
  isDeployToken,
  parseFlyTime,
  parseTokenTable,
  planRotation,
  redact,
} from './rotate-fly-deploy-token.mjs';

const TABLE = `Tokens for app "daifugo-together":
 ID                                         │ NAME              │ CREATED BY         │ EXPIRES AT                    │ REVOKED AT
 Kb1l10K3xayPKi3zkRDKvGk976HPJ88xkzPwlbzi5w │ github-production │ someone@example.com │ 2027-03-02 07:45:28 +0000 UTC │
 OldOldOldOldOldOldOldOldOldOldOldOldOldOld │ github-production │ someone@example.com │ 2026-12-01 00:00:00 +0000 UTC │ 2026-12-02 07:46:00 +0000 UTC
 OtherOtherOtherOtherOtherOtherOtherOtherOt │ flyctl deploy token │ someone@example.com │ 2046-01-01 00:00:00 +0000 UTC │
`;

const options = { tokenName: 'github-production', renewWithinDays: 60 };

describe('parseTokenTable', () => {
  it('reads ids, names, expiry and revocation from the table', () => {
    const rows = parseTokenTable(TABLE);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: 'Kb1l10K3xayPKi3zkRDKvGk976HPJ88xkzPwlbzi5w',
      name: 'github-production',
      revoked: false,
    });
    expect(rows[0].expiresAt?.toISOString()).toBe('2027-03-02T07:45:28.000Z');
    expect(rows[1].revoked).toBe(true);
  });

  it('returns nothing for a table without rows', () => {
    expect(
      parseTokenTable(
        'Tokens for app "x":\n ID │ NAME │ CREATED BY │ EXPIRES AT │ REVOKED AT\n',
      ),
    ).toEqual([]);
  });
});

describe('parseFlyTime', () => {
  it('honours the offset', () => {
    expect(parseFlyTime('2027-03-02 16:45:28 +0900 JST')?.toISOString()).toBe(
      '2027-03-02T07:45:28.000Z',
    );
  });
  it('returns null for text it cannot read', () => {
    expect(parseFlyTime('')).toBeNull();
    expect(parseFlyTime('never')).toBeNull();
  });
});

describe('planRotation', () => {
  const tokens = parseTokenTable(TABLE);

  it('keeps a token with more than 60 days left', () => {
    const plan = planRotation(
      tokens,
      new Date('2026-12-03T00:00:00Z'),
      options,
    );
    expect(plan.rotate).toBe(false);
    expect(plan.activeIds).toEqual([
      'Kb1l10K3xayPKi3zkRDKvGk976HPJ88xkzPwlbzi5w',
    ]);
  });

  it('rotates when fewer than 60 days are left, and revokes only the active token of that name', () => {
    const plan = planRotation(
      tokens,
      new Date('2027-01-05T00:00:00Z'),
      options,
    );
    expect(plan.rotate).toBe(true);
    expect(plan.activeIds).toEqual([
      'Kb1l10K3xayPKi3zkRDKvGk976HPJ88xkzPwlbzi5w',
    ]);
  });

  it('rotates when no active token of that name exists', () => {
    const plan = planRotation(
      tokens,
      new Date('2027-04-01T00:00:00Z'),
      options,
    );
    expect(plan.rotate).toBe(true);
    expect(plan.activeIds).toEqual([]);
  });

  it('rotates on --force', () => {
    const plan = planRotation(tokens, new Date('2026-12-03T00:00:00Z'), {
      ...options,
      force: true,
    });
    expect(plan.rotate).toBe(true);
  });
});

describe('token handling', () => {
  it('accepts only a single-line FlyV1 token', () => {
    expect(isDeployToken('FlyV1 fm2_abc,fm2_def')).toBe(true);
    expect(isDeployToken('FlyV1 fm2_abc\nmore')).toBe(false);
    expect(isDeployToken('fm2_abc')).toBe(false);
  });

  it('redacts anything that looks like a token', () => {
    expect(redact('error: FlyV1 fm2_secret,fm2_more happened')).toBe(
      'error: FlyV1 [redacted] happened',
    );
    expect(redact('bad fm2_abc+/=')).toBe('bad [redacted]');
  });
});
