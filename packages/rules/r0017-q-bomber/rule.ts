import type { CardChoiceRequest, RuleModule } from '@daifugo/core';

const CHOICE_PREFIX = 'q_bomber_';

export const rule: RuleModule = {
  meta: {
    ruleId: 'r0017-q-bomber',
    name: 'Q-ボンバー',
    description:
      'Qを含む手を出すと、出した本人を含む全員が、出したQと同じ枚数のカードを自分の手札から選んで捨てる。手札が足りない人は全部捨てる。ジョーカーをQの代わりに使った分は数えない。',
    kind: 'local',
    prefecture: '東京都',
    proposalId: '01KZ1F7X5MRKH0T7ENDPGS0W6E',
    contractVersion: 2,
    engineFeatures: [],
    messages: {
      q_bomber_choice: 'Q-ボンバーで捨てるカードを選んでください',
    },
  },
  hooks: {
    afterPlay(context, play, input) {
      const queenCount = play.cards.filter(
        (card) => card.kind === 'natural' && card.rank === 'Q',
      ).length;
      if (queenCount === 0) {
        return [];
      }

      if (input?.kind === 'cards') {
        const match = new RegExp(`^${CHOICE_PREFIX}([0-3])$`, 'u').exec(
          input.choiceId,
        );
        const player = match
          ? context.game.seats[Number.parseInt(match[1] ?? '', 10)]
          : undefined;
        if (!player) {
          return [];
        }
        return [
          {
            type: 'moveCards',
            from: { kind: 'hand', player },
            to: { kind: 'discard' },
            cards: { kind: 'specific', cardIds: [...input.cardIds] },
          },
        ];
      }

      const actor = context.game.field.current?.by;
      const orderedSeats = actor
        ? [actor, ...context.game.seats.filter((player) => player !== actor)]
        : [...context.game.seats];
      const choices: CardChoiceRequest[] = orderedSeats.flatMap((player) => {
        const hand = context.game.players.find(
          (candidate) => candidate.id === player,
        )?.hand;
        if (!hand || hand.length === 0) {
          return [];
        }
        const seatIndex = context.game.seats.indexOf(player);
        return [
          {
            player,
            choiceId: `${CHOICE_PREFIX}${String(seatIndex)}`,
            from: { kind: 'hand', player },
            cards: { kind: 'all' },
            count: Math.min(queenCount, hand.length),
            messageKey: 'q_bomber_choice',
          },
        ];
      });
      // 手札が残っているのが 1 人だけなら、そのゲームはこの手で終わる。
      // 同時の選択は 2 件以上の要求を必要とするので、要求を出さない。
      if (choices.length < 2) {
        return [];
      }
      const [first, ...additionalChoices] = choices;
      return first
        ? [
            {
              type: 'requestChoice',
              ...first,
              additionalChoices,
              simultaneous: true,
            },
          ]
        : [];
    },
  },
};
