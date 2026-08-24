/**
 * Child-process worker used by the idempotency test.
 *
 * Runs one settlement attempt against a shared SQLite file in a separate OS
 * process, so the exactly-once guarantee is exercised across real process
 * boundaries and real file locks rather than only within one event loop.
 *
 * usage: tsx settle-worker.ts <dbPath> <paymentId> <signature>
 */
import { PayLatch } from '../../src/engine.js';
import { SqlitePaymentStore } from '../../src/store/sqlite.js';
import { createFixtureSource } from './engine.js';

const [dbPath, paymentId, signature] = process.argv.slice(2);
if (dbPath === undefined || paymentId === undefined || signature === undefined) {
  throw new Error('usage: settle-worker.ts <dbPath> <paymentId> <signature>');
}

const store = new SqlitePaymentStore(dbPath);
const latch = new PayLatch({ store, source: createFixtureSource() });
const result = await latch.settlePayment({ paymentId, signature });
process.stdout.write(JSON.stringify({ outcome: result.outcome, safeToFulfill: result.safeToFulfill }));
await store.close();
