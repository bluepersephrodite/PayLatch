/**
 * End-to-end example: register an expected payment, verify a real devnet
 * transaction against it, and settle exactly once.
 *
 * Run with:  npx tsx examples/settle-order.ts
 *
 * Imports resolve exactly as they would for an external consumer of the
 * published package.
 */
import { rmSync } from 'node:fs';

import { PayLatch, RpcTransactionSource, toJson } from '@paylatch/core';
import { SqlitePaymentStore } from '@paylatch/core/sqlite';

const RPC_URL = process.env['SOLANA_RPC_URL'] ?? 'https://api.devnet.solana.com';
const DB_PATH = 'example-orders.db';

// A real, finalized devnet SPL transfer: 10 USDC (6 decimals).
const SIGNATURE =
  '5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto';
const RECIPIENT = 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ';
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

rmSync(DB_PATH, { force: true });

const store = new SqlitePaymentStore(DB_PATH);
const latch = new PayLatch({
  store,
  source: new RpcTransactionSource({ endpoint: RPC_URL }),
});

let shipments = 0;
function shipOrder(orderId: string): void {
  shipments += 1;
  console.log(`  >> shipping ${orderId} (shipment #${shipments})`);
}

// 1. Register what a valid payment must look like, before the customer pays.
const order = await latch.expectPayment({
  id: 'order-1043',
  recipient: RECIPIENT,
  mint: USDC_DEVNET,
  amount: 10_000_000n, // 10 USDC in base units. Never a float.
  requiredCommitment: 'finalized',
});
console.log(`1. Registered ${order.id}: expecting ${order.amount} base units of ${order.mint}`);

// 2. Preview the payment. This changes no state.
const preview = await latch.verifyPayment({ paymentId: order.id, signature: SIGNATURE });
console.log(`2. verifyPayment  -> ${preview.code} (preview only)`);
console.log(`     recipient ${preview.checks.recipient.status}, mint ${preview.checks.mint.status}, ` +
  `amount ${preview.checks.amount.status}, finality ${preview.checks.finality.status}`);

// 3. Settle. Only this call can authorize fulfilment.
const settlement = await latch.settlePayment({ paymentId: order.id, signature: SIGNATURE });
console.log(`3. settlePayment  -> ${settlement.outcome}, safeToFulfill=${settlement.safeToFulfill}`);
if (settlement.safeToFulfill) shipOrder(order.id);

// 4. Replay it, the way a retried webhook or a second worker would.
for (let attempt = 0; attempt < 5; attempt += 1) {
  const replay = await latch.settlePayment({ paymentId: order.id, signature: SIGNATURE });
  if (replay.safeToFulfill) shipOrder(order.id); // never runs
}
console.log(`4. Replayed 5 more times -> total shipments: ${shipments}`);

// 5. The same signature cannot pay a different order either.
await latch.expectPayment({
  id: 'order-1044',
  recipient: RECIPIENT,
  mint: USDC_DEVNET,
  amount: 10_000_000n,
});
const reuse = await latch.settlePayment({ paymentId: 'order-1044', signature: SIGNATURE });
console.log(`5. Reusing the signature for order-1044 -> ${reuse.outcome} (${reuse.code})`);

// 6. Exactly one settlement event exists, ready for webhook delivery.
const events = await latch.listEvents();
console.log(`6. Settlement events: ${events.length}`);
console.log(`     ${toJson(events[0])}`);

await store.close();
rmSync(DB_PATH, { force: true });

if (shipments !== 1) {
  console.error(`FAILED: order shipped ${shipments} times, expected exactly 1`);
  process.exitCode = 1;
} else {
  console.log('\nOK: a genuine payment authorized fulfilment exactly once.');
}
