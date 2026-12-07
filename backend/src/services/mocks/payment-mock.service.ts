import { mockPayments } from '../../data/mock-records';

export class ExpiredPaymentCursorError extends Error {}

export const paymentMockService = {
  all: () => mockPayments,
  incremental(cursor: number, limit: number) {
    if (cursor < 0 || cursor > mockPayments.length) throw new ExpiredPaymentCursorError('Payment cursor is no longer valid');
    const data = mockPayments.filter((item) => item.cursor > cursor).slice(0, limit);
    const nextCursor = data.at(-1)?.cursor ?? cursor;
    return { data, nextCursor, hasMore: nextCursor < mockPayments.length };
  },
};
