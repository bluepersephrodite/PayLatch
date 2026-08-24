import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { PayLatch } from '../src/engine.js';
import { UnsupportedOperationError } from '../src/errors.js';
import { FixtureTransactionSource } from '../src/solana/fixture-source.js';
import type { TransactionSource } from '../src/solana/types.js';
import { SqlitePaymentStore } from '../src/store/sqlite.js';
import { createFixtureSource } from './helpers/engine.js';
import { FIXTURES, fixtureLookup, UNKNOWN_SIGNATURE } from './helpers/fixtures.js';

const SPL = FIXTURES.splFinalized;

/**
 * A clock pinned just after the fixture landed on chain.
 *
 * Reconciliation discards signatures that predate the expected payment, so the
 * test clock is anchored to the captured block time. That keeps these tests
 * deterministic regardless of when they run.
 */
const FIXTURE_BLOCK_TIME_MS = Number(fixtureLookup(SPL.name).transaction!.blockTime) * 1000;
const clockAt = (offsetMs: number) => () => new Date(FIXTURE_BLOCK_TIME_MS + offsetMs);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'paylatch-reconcile-'));
  tempDirs.push(dir);
  return join(dir, 'paylatch.db');
}

/** A source whose history lookup returns the fixture for the recipient's accounts. */
function discoverableSource(historyFor: readonly string[]): FixtureTransactionSource {
  const source = new FixtureTransactionSource();
  source.set(SPL.signature, { lookup: fixtureLookup(SPL.name), historyFor });
  source.set(FIXTURES.splConfirmed.signature, {
    lookup: fixtureLookup(FIXTURES.splConfirmed.name),
    historyFor,
  });
  return source;
}

describe('recovery after an outage', () => {
  it('settles a payment that landed on chain while the service was down', async () => {
    const dbPath = tempDb();

    // 1. The application registers the expectation and records the signature
    //    the customer submitted.
    {
      const store = new SqlitePaymentStore(dbPath);
      const latch = new PayLatch({
        store,
        source: createFixtureSource(),
        now: clockAt(-60_000),
      });
      await latch.expectPayment({
        id: 'order-outage',
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      });
      await latch.attachSignature('order-outage', SPL.signature);
      // 2. The service dies before verifying anything.
      await store.close();
    }

    // 3. The service comes back and reconciles.
    {
      const store = new SqlitePaymentStore(dbPath);
      const latch = new PayLatch({
        store,
        source: createFixtureSource(),
        now: clockAt(60_000),
      });

      const before = await latch.getPayment('order-outage');
      expect(before?.status).toBe('PENDING');

      const report = await latch.reconcile();
      expect(report.checked).toBe(1);
      expect(report.settled).toHaveLength(1);
      expect(report.settled[0]?.paymentId).toBe('order-outage');
      expect(report.settled[0]?.signature).toBe(SPL.signature);
      expect(report.errors).toEqual([]);

      const after = await latch.getPayment('order-outage');
      expect(after?.status).toBe('SETTLED');
      expect(after?.signature).toBe(SPL.signature);
      expect(await store.listEvents()).toHaveLength(1);
      await store.close();
    }
  });

  it('does not settle twice when reconcile runs repeatedly', async () => {
    const dbPath = tempDb();
    const store = new SqlitePaymentStore(dbPath);
    const latch = new PayLatch({
      store,
      source: createFixtureSource(),
      now: clockAt(60_000),
    });
    await latch.expectPayment({
      id: 'order-repeat-reconcile',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await latch.attachSignature('order-repeat-reconcile', SPL.signature);

    const first = await latch.reconcile();
    expect(first.settled).toHaveLength(1);

    for (let i = 0; i < 3; i += 1) {
      const again = await latch.reconcile();
      // The payment is no longer PENDING, so it is not even a candidate.
      expect(again.settled).toHaveLength(0);
    }
    expect(await store.listEvents()).toHaveLength(1);
    await store.close();
  });
});

describe('discovery without a supplied signature', () => {
  it('finds the payment by scanning the recipient token account history', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({
      store,
      // The recipient's associated token account is what the engine derives
      // and scans; the fixture source answers history queries for it.
      source: discoverableSource([SPL.tokenAccount]),
      now: clockAt(60_000),
    });
    await latch.expectPayment({
      id: 'order-discovered',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });

    const report = await latch.reconcile({ discover: true });
    expect(report.settled).toHaveLength(1);
    expect(report.settled[0]?.signature).toBe(SPL.signature);

    const payment = await latch.getPayment('order-discovered');
    expect(payment?.status).toBe('SETTLED');
    await store.close();
  });

  it('finds the payment by its reference key', async () => {
    const store = new SqlitePaymentStore(':memory:');
    // A reference key is discovered by scanning that key's own history.
    const referenceKey = SPL.mint;
    const latch = new PayLatch({
      store,
      source: discoverableSource([referenceKey]),
      now: clockAt(60_000),
    });
    await latch.expectPayment({
      id: 'order-by-reference',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
      reference: referenceKey,
    });

    const report = await latch.reconcile({ discover: true });
    expect(report.settled).toHaveLength(1);
    await store.close();
  });

  it('ignores transactions that predate the expected payment', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({
      store,
      source: discoverableSource([SPL.tokenAccount]),
      // Registered an hour after the transaction landed, so it cannot be this
      // order's payment.
      now: clockAt(60 * 60 * 1000),
    });
    await latch.expectPayment({
      id: 'order-too-late',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });

    const report = await latch.reconcile({ discover: true });
    expect(report.settled).toHaveLength(0);
    expect(report.stillPending[0]?.candidatesChecked).toBe(0);
    await store.close();
  });

  it('requires a source that can query history', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const lookupOnly: TransactionSource = {
      lookupTransaction: async () => ({ status: null, transaction: null }),
    };
    const latch = new PayLatch({ store, source: lookupOnly });
    await latch.expectPayment({
      id: 'order-no-discovery',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await expect(latch.reconcile({ discover: true })).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    // Without discovery it degrades to checking attached signatures only.
    const report = await latch.reconcile({ discover: false });
    expect(report.stillPending).toHaveLength(1);
    await store.close();
  });
});

describe('reconcile outcomes', () => {
  it('keeps a payment pending and reports why when finality is insufficient', async () => {
    const CONFIRMED = FIXTURES.splConfirmed;
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({
      store,
      source: createFixtureSource(),
      now: clockAt(60_000),
    });
    await latch.expectPayment({
      id: 'order-awaiting-finality',
      recipient: CONFIRMED.ownerRecipient,
      mint: CONFIRMED.mint,
      amount: CONFIRMED.amount,
      requiredCommitment: 'finalized',
    });
    await latch.attachSignature('order-awaiting-finality', CONFIRMED.signature);

    const report = await latch.reconcile();
    expect(report.settled).toEqual([]);
    expect(report.stillPending).toHaveLength(1);
    expect(report.stillPending[0]?.code).toBe('NOT_CONFIRMED');
    expect(report.stillPending[0]?.message).toContain('finalized');

    const payment = await latch.getPayment('order-awaiting-finality');
    expect(payment?.status).toBe('PENDING');
    await store.close();
  });

  it('reports a payment with no candidate signature', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({ store, source: createFixtureSource(), now: clockAt(0) });
    await latch.expectPayment({
      id: 'order-unpaid',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const report = await latch.reconcile({ discover: false });
    expect(report.stillPending[0]?.candidatesChecked).toBe(0);
    expect(report.stillPending[0]?.message).toContain('No candidate signature');
    await store.close();
  });

  it('expires payments past their deadline instead of checking them forever', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({ store, source: createFixtureSource(), now: clockAt(0) });
    await latch.expectPayment({
      id: 'order-expired',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
      expiresAt: new Date(FIXTURE_BLOCK_TIME_MS - 1000),
    });

    const report = await latch.reconcile();
    expect(report.expired).toEqual(['order-expired']);
    expect((await latch.getPayment('order-expired'))?.status).toBe('EXPIRED');

    // An expired order cannot be settled even by a genuinely valid payment.
    const attempt = await latch.settlePayment({
      paymentId: 'order-expired',
      signature: SPL.signature,
    });
    expect(attempt.safeToFulfill).toBe(false);
    expect(attempt.code).toBe('PAYMENT_NOT_PENDING');
    await store.close();
  });

  it('records an unusable candidate signature without settling', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({ store, source: createFixtureSource(), now: clockAt(0) });
    await latch.expectPayment({
      id: 'order-bad-candidate',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await latch.attachSignature('order-bad-candidate', UNKNOWN_SIGNATURE);

    const report = await latch.reconcile({ discover: false });
    expect(report.settled).toEqual([]);
    expect(report.stillPending[0]?.code).toBe('NOT_FOUND');
    await store.close();
  });

  it('scopes a run to specific payment ids', async () => {
    const store = new SqlitePaymentStore(':memory:');
    const latch = new PayLatch({ store, source: createFixtureSource(), now: clockAt(60_000) });
    for (const id of ['order-x', 'order-y']) {
      await latch.expectPayment({
        id,
        recipient: SPL.ownerRecipient,
        mint: SPL.mint,
        amount: SPL.amount,
      });
    }
    await latch.attachSignature('order-x', SPL.signature);

    const report = await latch.reconcile({ paymentIds: ['order-y'], discover: false });
    expect(report.checked).toBe(1);
    expect(report.settled).toEqual([]);
    expect((await latch.getPayment('order-x'))?.status).toBe('PENDING');
    await store.close();
  });
});
