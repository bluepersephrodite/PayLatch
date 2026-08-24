import { describe, expect, it } from 'vitest';

import { PayLatch } from '../../src/engine.js';
import { extractCredits, selectRecipientCredits } from '../../src/solana/credits.js';
import { RpcTransactionSource } from '../../src/solana/rpc-source.js';
import type { ObservedCredit } from '../../src/types.js';
import { SqlitePaymentStore } from '../../src/store/sqlite.js';
import { ENABLED, liveSource } from './helpers.js';

/**
 * Live devnet tests that source their own subject transaction.
 *
 * Nothing here is pinned to a signature, so these keep working after public RPC
 * nodes prune old history. They find a real SPL transfer that is currently on
 * chain, read the recipient, mint and amount out of the ledger, and check that
 * PayLatch reaches the correct verdict for both the true expectation and each
 * corrupted variant of it.
 */

/** Circle's devnet USDC mint: a reliably busy account to sample transfers from. */
const BUSY_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

interface Sample {
  readonly signature: string;
  readonly credit: ObservedCredit;
}

/** Find a currently finalized SPL transfer with a clean single-owner credit. */
async function findFinalizedTransfer(source: RpcTransactionSource): Promise<Sample | null> {
  const refs = await source.getSignaturesForAddress(BUSY_MINT, { limit: 8 });
  for (const ref of refs) {
    if (ref.err !== null && ref.err !== undefined) continue;
    const lookup = await source.lookupTransaction(ref.signature).catch(() => null);
    if (lookup?.transaction == null) continue;
    if (lookup.transaction.meta.err !== null) continue;
    if (lookup.status?.confirmationStatus !== 'finalized') continue;

    const credits = extractCredits(lookup.transaction).filter(
      (credit) => credit.owner !== null && credit.mint === BUSY_MINT,
    );
    if (credits.length !== 1) continue;
    const credit = credits[0]!;
    // Only accept a credit that is unambiguously attributable to one owner.
    const owned = selectRecipientCredits(credits, credit.owner!);
    if (owned.length !== 1) continue;
    return { signature: ref.signature, credit };
  }
  return null;
}

function harness() {
  const store = new SqlitePaymentStore(':memory:');
  const source = liveSource();
  return { store, source, latch: new PayLatch({ store, source }) };
}

describe.skipIf(!ENABLED)('live devnet verification of a currently on-chain transfer', () => {
  it('accepts the true expectation and rejects every corruption of it', async (context) => {
    const probe = liveSource();
    const sample = await findFinalizedTransfer(probe);
    if (sample === null) {
      console.warn('[devnet] no clean finalized SPL transfer found in the sampled window');
      return context.skip();
    }

    const { signature, credit } = sample;
    const recipient = credit.owner!;
    const { latch, store } = harness();

    try {
      // 1. The true expectation must be accepted.
      await latch.expectPayment({
        id: 'live-true',
        recipient,
        mint: credit.mint,
        amount: credit.amount,
        requiredCommitment: 'finalized',
      });
      const valid = await latch.verifyPayment({ paymentId: 'live-true', signature });
      expect(valid.code, `signature ${signature}`).toBe('VALID_PAYMENT');
      expect(valid.safeToFulfill).toBe(true);
      expect(valid.observed?.observedAmount).toBe(credit.amount);

      // 2. Each corrupted expectation must be rejected with the right reason.
      const corruptions = [
        {
          id: 'live-amount',
          expected: 'WRONG_AMOUNT',
          input: { recipient, mint: credit.mint, amount: credit.amount + 1n },
        },
        {
          id: 'live-mint',
          expected: 'WRONG_MINT',
          input: {
            recipient,
            mint: 'So11111111111111111111111111111111111111112',
            amount: credit.amount,
          },
        },
        {
          id: 'live-recipient',
          expected: 'WRONG_RECIPIENT',
          // The mint account itself is never credited tokens by a transfer.
          input: { recipient: BUSY_MINT, mint: credit.mint, amount: credit.amount },
        },
      ] as const;

      for (const corruption of corruptions) {
        await latch.expectPayment({ id: corruption.id, ...corruption.input });
        const result = await latch.verifyPayment({
          paymentId: corruption.id,
          signature,
        });
        expect(result.code, corruption.id).toBe(corruption.expected);
        expect(result.safeToFulfill).toBe(false);
      }

      // 3. Settlement is exactly once against live data.
      const first = await latch.settlePayment({ paymentId: 'live-true', signature });
      const second = await latch.settlePayment({ paymentId: 'live-true', signature });
      expect(first.safeToFulfill).toBe(true);
      expect(second.safeToFulfill).toBe(false);
      expect(await store.listEvents()).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('reports NOT_FOUND for a well-formed signature that was never submitted', async () => {
    const { latch, store } = harness();
    try {
      await latch.expectPayment({
        id: 'live-missing',
        recipient: BUSY_MINT,
        mint: BUSY_MINT,
        amount: 1n,
      });
      const result = await latch.verifyPayment({
        paymentId: 'live-missing',
        signature:
          '41watKr619PW4ghmoto2Lt4Z1wq1BRzPA1wjy25UU9fnbX3sfpGpWG2pGcs3ygL57bceLhVgnGUTCAVFPjMX7tsX',
      });
      expect(result.code).toBe('NOT_FOUND');
      expect(result.observed).toBeNull();
    } finally {
      await store.close();
    }
  });
});
