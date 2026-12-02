import type { RuleModule } from '@daifugo/core';

export const rule: RuleModule = {
  meta: {
    ruleId: 'r0020-nine-reverse',
    name: '9-リバース',
    description:
      '9を含む手を出すと、進行方向が逆になる。9を何枚含んでいても、逆になるのは1回だけ。ジョーカーを9の代わりに使った分は数えない。',
    kind: 'local',
    prefecture: '東京都',
    proposalId: '01KZ1FMS68BBPNVWX9G4CZG5JH',
    contractVersion: 1,
    messages: {},
  },
  hooks: {
    afterPlay(_context, play) {
      const containsNaturalNine = play.cards.some(
        (card) => card.kind === 'natural' && card.rank === '9',
      );
      return containsNaturalNine ? [{ type: 'reverseTurnOrder' }] : [];
    },
  },
};
