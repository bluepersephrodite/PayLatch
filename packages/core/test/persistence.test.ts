import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { PayLatch } from '../src/engine.js';
import { DuplicatePaymentIdError } from '../src/errors.js';
import { SqlitePaymentStore } from '../src/store/sqlite.js';
import { createFixtureSource } from './helpers/engine.js';
import { FIXTURES } from './helpers/fixtures.js';

const SPL = FIXTURES.splFinalized;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'paylatch-persist-'));
  tempDirs.push(dir);
  return join(dir, 'paylatch.db');
}

/** Open an engine against a database file, as a fresh process would. */
function open(dbPath: string): { latch: PayLatch; store: SqlitePaymentStore } {
  const store = new SqlitePaymentStore(dbPath);
  return { latch: new PayLatch({ store, source: createFixtureSource() }), store };
}

describe('durability across restart', () => {
  it('remembers settled signatures after the process that settled them is gone', async () => {
    const dbPath = tempDb();

    // --- first "process" ---------------------------------------------------
    {
      const { latch, store } = open(dbPath);
      await latch.expectPayment({
        id: 'order-restart',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      });
      const settled = await latch.settlePayment({
        paymentId: 'order-restart',
        signature: SPL.signature,
      });
      expect(settled.safeToFulfill).toBe(true);
      await store.close();
    }

    expect(existsSync(dbPath)).toBe(true);

    // --- second "process", same database file ------------------------------
    {
      const { latch, store } = open(dbPath);
      const payment = await latch.getPayment('order-restart');
      expect(payment?.status).toBe('SETTLED');
      expect(payment?.signature).toBe(SPL.signature);
      expect(payment?.settledAt).not.toBeNull();
      expect(payment?.amount).toBe(SPL.amount);

      // The critical property: the signature is still spent.
      const replay = await latch.settlePayment({
        paymentId: 'order-restart',
        signature: SPL.signature,
      });
      expect(replay.safeToFulfill).toBe(false);
      expect(replay.outcome).toBe('ALREADY_SETTLED');

      expect(await store.listEvents()).toHaveLength(1);
      await store.close();
    }
  });

  it('keeps a signature spent against a different order after restart', async () => {
    const dbPath = tempDb();
    {
      const { latch, store } = open(dbPath);
      await latch.expectPayment({
        id: 'order-a',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      });
      await latch.settlePayment({ paymentId: 'order-a', signature: SPL.signature });
      await store.close();
    }
    {
      const { latch, store } = open(dbPath);
      await latch.expectPayment({
        id: 'order-b',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      });
      const result = await latch.settlePayment({ paymentId: 'order-b', signature: SPL.signature });
      expect(result.safeToFulfill).toBe(false);
      expect(result.outcome).toBe('SIGNATURE_ALREADY_USED');
      await store.close();
    }
  });

  it('preserves pending payments so they can be reconciled later', async () => {
    const dbPath = tempDb();
    {
      const { latch, store } = open(dbPath);
      await latch.expectPayment({
        id: 'order-pending',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
        metadata: { cart: 'abc', items: 3 },
      });
      await latch.attachSignature('order-pending', SPL.signature);
      await store.close();
    }
    {
      const { latch, store } = open(dbPath);
      const payment = await latch.getPayment('order-pending');
      expect(payment?.status).toBe('PENDING');
      expect(payment?.candidateSignature).toBe(SPL.signature);
      expect(payment?.metadata).toEqual({ cart: 'abc', items: 3 });
      await store.close();
    }
  });
});

describe('amount precision', () => {
  it('round-trips a u64 amount larger than Number.MAX_SAFE_INTEGER exactly', async () => {
    const dbPath = tempDb();
    const huge = 18_446_744_073_709_551_615n; // u64::MAX
    expect(huge).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));

    {
      const { latch, store } = open(dbPath);
      await latch.expectPayment({
        id: 'order-huge',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: huge,
      });
      await store.close();
    }
    {
      const { latch, store } = open(dbPath);
      const payment = await latch.getPayment('order-huge');
      expect(payment?.amount).toBe(huge);
      expect(payment?.amount.toString()).toBe('18446744073709551615');
      await store.close();
    }
  });

  it('accepts decimal strings for amounts beyond the safe integer range', async () => {
    const { latch, store } = open(tempDb());
    const payment = await latch.expectPayment({
      id: 'order-string-amount',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: '9007199254740993',
    });
    expect(payment.amount).toBe(9_007_199_254_740_993n);
    await store.close();
  });
});

describe('payment identity', () => {
  it('rejects registering the same order id twice', async () => {
    const { latch, store } = open(tempDb());
    await latch.expectPayment({
      id: 'order-dup-id',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await expect(
      latch.expectPayment({
        id: 'order-dup-id',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      }),
    ).rejects.toBeInstanceOf(DuplicatePaymentIdError);
    await store.close();
  });
});

describe('settlement event outbox', () => {
  it('exposes undelivered events and records delivery', async () => {
    const dbPath = tempDb();
    const { latch, store } = open(dbPath);
    await latch.expectPayment({
      id: 'order-outbox',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await latch.settlePayment({ paymentId: 'order-outbox', signature: SPL.signature });

    const undelivered = await store.listEvents({ undeliveredOnly: true });
    expect(undelivered).toHaveLength(1);
    await latch.markEventDelivered(undelivered[0]!.id);
    expect(await store.listEvents({ undeliveredOnly: true })).toEqual([]);
    expect(await store.listEvents()).toHaveLength(1);
    await store.close();

    // Delivery state is durable too.
    const reopened = new SqlitePaymentStore(dbPath);
    expect((await reopened.listEvents())[0]?.deliveredAt).not.toBeNull();
    await reopened.close();
  });
});
