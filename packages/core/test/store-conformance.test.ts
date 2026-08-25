import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DuplicatePaymentIdError, PaymentNotFoundError } from '../src/errors.js';
import { MemoryPaymentStore } from '../src/store/memory.js';
import { SqlitePaymentStore } from '../src/store/sqlite.js';
import type { PaymentStore, SettleInput } from '../src/store/types.js';
import type { PaymentRecord } from '../src/types.js';

/**
 * One conformance suite, run against every PaymentStore implementation.
 *
 * The engine's exactly-once guarantee is delegated entirely to the store, so a
 * second implementation is only safe if it is behaviourally identical to the
 * first. Sharing the suite is what keeps them from drifting.
 */

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const IMPLEMENTATIONS: readonly { name: string; create: () => PaymentStore }[] = [
  { name: 'MemoryPaymentStore', create: () => new MemoryPaymentStore() },
  {
    name: 'SqlitePaymentStore (file)',
    create: () => {
      const dir = mkdtempSync(join(tmpdir(), 'paylatch-conf-'));
      tempDirs.push(dir);
      return new SqlitePaymentStore(join(dir, 'store.db'));
    },
  },
];

const RECIPIENT = 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SIG_A =
  '5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto';
const SIG_B =
  '3jDRckwMVdfGnd1S7G5spK8kssoeEGdGiVGd6Ccro9JHK7me4b7Tjk3QUNRhweVkMByY1AWu3oWxDPAQEvqWQdbV';

function record(id: string, overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id,
    recipient: RECIPIENT,
    mint: MINT,
    amount: 10_000_000n,
    requiredCommitment: 'finalized',
    reference: null,
    status: 'PENDING',
    signature: null,
    candidateSignature: null,
    createdAt: '2026-08-24T21:00:00.000Z',
    expiresAt: null,
    settledAt: null,
    lastCheckedAt: null,
    lastOutcome: null,
    metadata: {},
    ...overrides,
  };
}

function settleInput(paymentId: string, signature: string): SettleInput {
  return {
    paymentId,
    signature,
    amount: 10_000_000n,
    mint: MINT,
    recipient: RECIPIENT,
    slot: '487537279',
    settledAt: '2026-08-24T21:05:00.000Z',
  };
}

describe.each(IMPLEMENTATIONS)('$name', ({ create }) => {
  it('rejects a duplicate payment id', async () => {
    const store = create();
    await store.createPayment(record('a'));
    await expect(store.createPayment(record('a'))).rejects.toBeInstanceOf(DuplicatePaymentIdError);
    await store.close();
  });

  it('round-trips a payment including a u64 amount and metadata', async () => {
    const store = create();
    const huge = 18_446_744_073_709_551_615n;
    await store.createPayment(
      record('big', { amount: huge, metadata: { cart: 'x', n: 3 }, reference: MINT }),
    );
    const found = await store.getPayment('big');
    expect(found?.amount).toBe(huge);
    expect(found?.metadata).toEqual({ cart: 'x', n: 3 });
    expect(found?.reference).toBe(MINT);
    expect(await store.getPayment('missing')).toBeNull();
    await store.close();
  });

  it('filters and orders listPayments', async () => {
    const store = create();
    await store.createPayment(record('p1', { createdAt: '2026-08-24T21:00:00.000Z' }));
    await store.createPayment(record('p2', { createdAt: '2026-08-24T22:00:00.000Z' }));
    await store.settle(settleInput('p1', SIG_A));

    expect((await store.listPayments({ status: 'PENDING' })).map((p) => p.id)).toEqual(['p2']);
    expect((await store.listPayments({ status: 'SETTLED' })).map((p) => p.id)).toEqual(['p1']);
    expect((await store.listPayments()).map((p) => p.id)).toEqual(['p1', 'p2']);
    expect((await store.listPayments({ limit: 1 })).map((p) => p.id)).toEqual(['p1']);
    await store.close();
  });

  it('applies settlement exactly once across 25 attempts', async () => {
    const store = create();
    await store.createPayment(record('once'));

    const kinds: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      kinds.push((await store.settle(settleInput('once', SIG_A))).kind);
    }

    expect(kinds.filter((kind) => kind === 'APPLIED')).toHaveLength(1);
    expect(kinds[0]).toBe('APPLIED');
    expect(new Set(kinds.slice(1))).toEqual(new Set(['ALREADY_SETTLED']));
    expect(await store.listEvents()).toHaveLength(1);
    expect((await store.listEvents())[0]?.idempotencyKey).toBe('payment.settled:once');
    await store.close();
  });

  it('refuses to reuse a signature for another payment', async () => {
    const store = create();
    await store.createPayment(record('first'));
    await store.createPayment(record('second'));
    await store.settle(settleInput('first', SIG_A));

    const outcome = await store.settle(settleInput('second', SIG_A));
    expect(outcome.kind).toBe('SIGNATURE_ALREADY_USED');
    if (outcome.kind === 'SIGNATURE_ALREADY_USED') {
      expect(outcome.usedByPaymentId).toBe('first');
    }
    expect((await store.getPayment('second'))?.status).toBe('PENDING');
    await store.close();
  });

  it('refuses a second signature for a settled payment', async () => {
    const store = create();
    await store.createPayment(record('settled'));
    await store.settle(settleInput('settled', SIG_A));
    expect((await store.settle(settleInput('settled', SIG_B))).kind).toBe(
      'ALREADY_SETTLED_OTHER_SIGNATURE',
    );
    expect(await store.listEvents()).toHaveLength(1);
    await store.close();
  });

  it('refuses settlement of a canceled or expired payment', async () => {
    const store = create();
    await store.createPayment(record('canceled'));
    await store.createPayment(record('expired'));
    await store.cancelPayment('canceled', '2026-08-24T21:01:00.000Z');
    await store.markExpired('expired', '2026-08-24T21:01:00.000Z');

    expect((await store.settle(settleInput('canceled', SIG_A))).kind).toBe('PAYMENT_NOT_PENDING');
    expect((await store.settle(settleInput('expired', SIG_B))).kind).toBe('PAYMENT_NOT_PENDING');
    expect(await store.listEvents()).toEqual([]);
    await store.close();
  });

  it('does not transition a settled payment to expired or canceled', async () => {
    const store = create();
    await store.createPayment(record('done'));
    await store.settle(settleInput('done', SIG_A));
    expect((await store.markExpired('done', '2026-08-24T22:00:00.000Z')).status).toBe('SETTLED');
    expect((await store.cancelPayment('done', '2026-08-24T22:00:00.000Z')).status).toBe('SETTLED');
    await store.close();
  });

  it('records the settlement and exposes it by signature', async () => {
    const store = create();
    await store.createPayment(record('rec'));
    await store.settle(settleInput('rec', SIG_A));
    const settlement = await store.getSettlementBySignature(SIG_A);
    expect(settlement?.paymentId).toBe('rec');
    expect(settlement?.amount).toBe(10_000_000n);
    expect(settlement?.slot).toBe('487537279');
    expect(await store.getSettlementBySignature(SIG_B)).toBeNull();
    await store.close();
  });

  it('tracks attempts and candidate signatures', async () => {
    const store = create();
    await store.createPayment(record('track'));
    await store.setCandidateSignature('track', SIG_A);
    expect((await store.getPayment('track'))?.candidateSignature).toBe(SIG_A);

    await store.updateTracking('track', {
      lastCheckedAt: '2026-08-24T21:02:00.000Z',
      lastOutcome: 'WRONG_AMOUNT',
    });
    const tracked = await store.getPayment('track');
    expect(tracked?.lastOutcome).toBe('WRONG_AMOUNT');
    // updateTracking must not clear an existing candidate signature.
    expect(tracked?.candidateSignature).toBe(SIG_A);

    await store.recordAttempt({
      paymentId: 'track',
      signature: SIG_A,
      code: 'WRONG_AMOUNT',
      safeToFulfill: false,
      createdAt: '2026-08-24T21:02:00.000Z',
    });
    const attempts = await store.listAttempts('track');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.safeToFulfill).toBe(false);
    await store.close();
  });

  it('marks events delivered', async () => {
    const store = create();
    await store.createPayment(record('evt'));
    await store.settle(settleInput('evt', SIG_A));
    const undelivered = await store.listEvents({ undeliveredOnly: true });
    expect(undelivered).toHaveLength(1);

    await store.markEventDelivered(undelivered[0]!.id, '2026-08-24T21:10:00.000Z');
    expect(await store.listEvents({ undeliveredOnly: true })).toEqual([]);
    expect((await store.listEvents())[0]?.deliveredAt).toBe('2026-08-24T21:10:00.000Z');
    await store.close();
  });

  it('throws for operations on an unknown payment', async () => {
    const store = create();
    await expect(store.settle(settleInput('ghost', SIG_A))).rejects.toBeInstanceOf(
      PaymentNotFoundError,
    );
    await expect(store.setCandidateSignature('ghost', SIG_A)).rejects.toBeInstanceOf(
      PaymentNotFoundError,
    );
    await store.close();
  });
});
