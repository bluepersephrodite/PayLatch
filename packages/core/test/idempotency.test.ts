import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { PayLatch } from '../src/engine.js';
import { SqlitePaymentStore } from '../src/store/sqlite.js';
import { createFixtureSource, createHarness, type TestHarness } from './helpers/engine.js';
import { FIXTURES } from './helpers/fixtures.js';

const execFileAsync = promisify(execFile);
const SPL = FIXTURES.splFinalized;

let harness: TestHarness;
const tempDirs: string[] = [];

afterEach(async () => {
  await harness?.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(name = 'paylatch.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'paylatch-idem-'));
  tempDirs.push(dir);
  return join(dir, name);
}

async function registerValidPayment(latch: PayLatch, id: string): Promise<void> {
  await latch.expectPayment({
    id,
    recipient: SPL.ownerRecipient,
    mint: SPL.mint,
    amount: SPL.amount,
    requiredCommitment: 'finalized',
  });
}

describe('exactly-once settlement', () => {
  it('accepts exactly one settlement when the same valid payment is processed 25 times', async () => {
    harness = createHarness();
    const { latch, store } = harness;
    await registerValidPayment(latch, 'order-repeat');

    const outcomes: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const result = await latch.settlePayment({
        paymentId: 'order-repeat',
        signature: SPL.signature,
      });
      outcomes.push(result.outcome);
      if (result.safeToFulfill) expect(result.outcome).toBe('APPLIED');
    }

    expect(outcomes.filter((outcome) => outcome === 'APPLIED')).toHaveLength(1);
    expect(outcomes[0]).toBe('APPLIED');
    expect(new Set(outcomes.slice(1))).toEqual(new Set(['ALREADY_SETTLED']));

    // Exactly one settlement transition and exactly one event.
    const events = await store.listEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('payment.settled');
    expect(events[0]?.idempotencyKey).toBe('payment.settled:order-repeat');
    expect(events[0]?.amount).toBe(SPL.amount);

    const settlement = await store.getSettlementBySignature(SPL.signature);
    expect(settlement?.paymentId).toBe('order-repeat');

    // Every attempt is recorded, but only one authorized fulfillment.
    const attempts = await store.listAttempts('order-repeat');
    expect(attempts).toHaveLength(25);
    expect(attempts.filter((attempt) => attempt.safeToFulfill)).toHaveLength(1);
  });

  it('returns safeToFulfill true exactly once under concurrent settlement', async () => {
    harness = createHarness();
    const { latch, store } = harness;
    await registerValidPayment(latch, 'order-concurrent');

    const results = await Promise.all(
      Array.from({ length: 32 }, () =>
        latch.settlePayment({ paymentId: 'order-concurrent', signature: SPL.signature }),
      ),
    );

    expect(results.filter((result) => result.safeToFulfill)).toHaveLength(1);
    expect(await store.listEvents()).toHaveLength(1);
  });

  it('serializes settlement across independent connections to the same database', async () => {
    const dbPath = tempDb();
    const source = createFixtureSource();
    const storeA = new SqlitePaymentStore(dbPath);
    const storeB = new SqlitePaymentStore(dbPath);
    const latchA = new PayLatch({ store: storeA, source });
    const latchB = new PayLatch({ store: storeB, source });

    await registerValidPayment(latchA, 'order-two-connections');

    const results = await Promise.all([
      latchA.settlePayment({ paymentId: 'order-two-connections', signature: SPL.signature }),
      latchB.settlePayment({ paymentId: 'order-two-connections', signature: SPL.signature }),
      latchA.settlePayment({ paymentId: 'order-two-connections', signature: SPL.signature }),
      latchB.settlePayment({ paymentId: 'order-two-connections', signature: SPL.signature }),
    ]);

    expect(results.filter((result) => result.safeToFulfill)).toHaveLength(1);
    expect(await storeA.listEvents()).toHaveLength(1);
    await storeA.close();
    await storeB.close();
  });

  it('accepts exactly one settlement when separate OS processes race', async () => {
    const dbPath = tempDb();
    const setupStore = new SqlitePaymentStore(dbPath);
    const setupLatch = new PayLatch({ store: setupStore, source: createFixtureSource() });
    await registerValidPayment(setupLatch, 'order-multiprocess');
    await setupStore.close();

    const worker = join(import.meta.dirname, 'helpers', 'settle-worker.ts');
    const runs = await Promise.all(
      Array.from({ length: 4 }, () =>
        execFileAsync(
          process.execPath,
          [
            join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
            worker,
            dbPath,
            'order-multiprocess',
            SPL.signature,
          ],
          { cwd: process.cwd() },
        ),
      ),
    );

    const outcomes = runs.map(
      (run) => JSON.parse(run.stdout) as { outcome: string; safeToFulfill: boolean },
    );
    expect(outcomes.filter((outcome) => outcome.safeToFulfill)).toHaveLength(1);

    const verifyStore = new SqlitePaymentStore(dbPath);
    expect(await verifyStore.listEvents()).toHaveLength(1);
    await verifyStore.close();
  }, 60_000);
});

describe('signature reuse across payments', () => {
  it('refuses to settle a second order with an already-used signature', async () => {
    harness = createHarness();
    const { latch } = harness;
    await registerValidPayment(latch, 'order-first');
    await registerValidPayment(latch, 'order-second');

    const first = await latch.settlePayment({
      paymentId: 'order-first',
      signature: SPL.signature,
    });
    expect(first.outcome).toBe('APPLIED');
    expect(first.safeToFulfill).toBe(true);

    const second = await latch.settlePayment({
      paymentId: 'order-second',
      signature: SPL.signature,
    });
    expect(second.safeToFulfill).toBe(false);
    expect(second.code).toBe('DUPLICATE');
    expect(second.outcome).toBe('SIGNATURE_ALREADY_USED');
    expect(second.message).toContain('order-first');

    const secondPayment = await latch.getPayment('order-second');
    expect(secondPayment?.status).toBe('PENDING');
    expect(secondPayment?.signature).toBeNull();
  });

  it('reports DUPLICATE from read-only verification once a signature is consumed', async () => {
    harness = createHarness();
    const { latch } = harness;
    await registerValidPayment(latch, 'order-consumed');
    await registerValidPayment(latch, 'order-other');
    await latch.settlePayment({ paymentId: 'order-consumed', signature: SPL.signature });

    const sameOrder = await latch.verifyPayment({
      paymentId: 'order-consumed',
      signature: SPL.signature,
    });
    expect(sameOrder.code).toBe('DUPLICATE');
    expect(sameOrder.safeToFulfill).toBe(false);

    const otherOrder = await latch.verifyPayment({
      paymentId: 'order-other',
      signature: SPL.signature,
    });
    expect(otherOrder.code).toBe('DUPLICATE');
    expect(otherOrder.checks.duplicate.status).toBe('FAIL');
  });

  it('refuses a second signature for an already settled payment', async () => {
    harness = createHarness();
    const { latch } = harness;
    await latch.expectPayment({
      id: 'order-settled-once',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await latch.settlePayment({ paymentId: 'order-settled-once', signature: SPL.signature });

    const again = await latch.settlePayment({
      paymentId: 'order-settled-once',
      signature: FIXTURES.splConfirmed.signature,
    });
    expect(again.safeToFulfill).toBe(false);
    expect(again.outcome).not.toBe('APPLIED');
    expect(await harness.store.listEvents()).toHaveLength(1);
  });
});

describe('rejected payments do not consume the signature', () => {
  it('leaves the payment settleable after a wrong-amount attempt', async () => {
    harness = createHarness();
    const { latch, store } = harness;
    await latch.expectPayment({
      id: 'order-retry',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount + 5n,
    });

    const rejected = await latch.settlePayment({
      paymentId: 'order-retry',
      signature: SPL.signature,
    });
    expect(rejected.outcome).toBe('NOT_APPLIED');
    expect(rejected.code).toBe('WRONG_AMOUNT');
    expect(await store.getSettlementBySignature(SPL.signature)).toBeNull();
    expect(await store.listEvents()).toEqual([]);

    const payment = await latch.getPayment('order-retry');
    expect(payment?.status).toBe('PENDING');
    expect(payment?.lastOutcome).toBe('WRONG_AMOUNT');
  });
});
