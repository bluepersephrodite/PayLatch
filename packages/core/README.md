# @paylatch/core

Solana settlement and reconciliation engine: verify an onchain payment before turning it into a business action.

```ts
import { PayLatch, RpcTransactionSource } from '@paylatch/core';
import { SqlitePaymentStore } from '@paylatch/core/sqlite';

const latch = new PayLatch({
  store: new SqlitePaymentStore('paylatch.db'),
  source: new RpcTransactionSource({ endpoint: process.env.SOLANA_RPC_URL }),
});

await latch.expectPayment({
  id: 'order-1043',
  recipient: 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ',
  mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  amount: 10_000_000n,
  requiredCommitment: 'finalized',
});

const settlement = await latch.settlePayment({ paymentId: 'order-1043', signature });
if (settlement.safeToFulfill) {
  await shipOrder('order-1043');   // runs at most once, ever
}
```

Verifies recipient, exact mint, exact amount, execution result and commitment level against real ledger data, and guarantees a signature can settle at most one payment, once.

This package never signs a transaction and never handles a private key.

See the [repository README](https://github.com/bluepersephrodite/PayLatch#readme) for the full design, verification rules, idempotency guarantees and reconciliation behaviour.

MIT
