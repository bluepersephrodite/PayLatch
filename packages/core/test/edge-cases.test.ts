import { afterEach, describe, expect, it } from 'vitest';

import { extractTokenCredits } from '../src/solana/credits.js';
import type { RawTransaction } from '../src/solana/types.js';
import { createHarness, type TestHarness } from './helpers/engine.js';
import { FIXTURES, fixtureLookup } from './helpers/fixtures.js';

/** A validly formatted signature used to stand in for a second transaction. */
const ALTERNATE_SIGNATURE =
  '41watKr619PW4ghmoto2Lt4Z1wq1BRzPA1wjy25UU9fnbX3sfpGpWG2pGcs3ygL57bceLhVgnGUTCAVFPjMX7tsX';

const SPL = FIXTURES.splFinalized;

let harness: TestHarness;
afterEach(async () => {
  await harness?.close();
});

/**
 * Synthetic transaction, used only for an arithmetic edge case that cannot be
 * sourced from devnet on demand. Every other test in this suite runs against
 * captured real ledger data.
 */
function transactionWithBalances(
  pre: { accountIndex: number; mint: string; amount: string }[],
  post: { accountIndex: number; mint: string; amount: string }[],
  accountKeys: string[],
): RawTransaction {
  const map = (entry: { accountIndex: number; mint: string; amount: string }) => ({
    accountIndex: entry.accountIndex,
    mint: entry.mint,
    owner: 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ',
    programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    uiTokenAmount: { amount: entry.amount, decimals: 6 },
  });
  return {
    signature: SPL.signature,
    slot: '1',
    blockTime: '1787606456',
    accountKeys,
    meta: {
      err: null,
      fee: '5000',
      preBalances: accountKeys.map(() => '0'),
      postBalances: accountKeys.map(() => '0'),
      preTokenBalances: pre.map(map),
      postTokenBalances: post.map(map),
    },
  };
}

const MINT_A = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MINT_B = 'So11111111111111111111111111111111111111112';
const ACCOUNT = '6vJzoQmpEwsFnr7wAoBnzsQpLT7WkCCopD87ae68zyqs';

describe('balance diffing across a mint change', () => {
  it('does not subtract a different mint prior balance from the credit', () => {
    // A token account closed and re-created for a different mint inside one
    // transaction. Diffing 500 of mint B against 900 of mint A would report a
    // fabricated credit relationship between two unrelated tokens.
    const tx = transactionWithBalances(
      [{ accountIndex: 0, mint: MINT_A, amount: '900' }],
      [{ accountIndex: 0, mint: MINT_B, amount: '500' }],
      [ACCOUNT],
    );
    const credits = extractTokenCredits(tx);
    expect(credits).toHaveLength(1);
    expect(credits[0]!.mint).toBe(MINT_B);
    // The whole post balance is the credit: there was no prior balance of B.
    expect(credits[0]!.amount).toBe(500n);
  });

  it('still subtracts normally when the mint is unchanged', () => {
    const tx = transactionWithBalances(
      [{ accountIndex: 0, mint: MINT_A, amount: '900' }],
      [{ accountIndex: 0, mint: MINT_A, amount: '1400' }],
      [ACCOUNT],
    );
    expect(extractTokenCredits(tx)[0]!.amount).toBe(500n);
  });

  it('treats an account created during the transaction as starting from zero', () => {
    const tx = transactionWithBalances([], [{ accountIndex: 0, mint: MINT_A, amount: '750' }], [
      ACCOUNT,
    ]);
    expect(extractTokenCredits(tx)[0]!.amount).toBe(750n);
  });

  it('ignores a credit whose account index does not resolve', () => {
    // An unattributable credit must never satisfy a payment.
    const tx = transactionWithBalances([], [{ accountIndex: 7, mint: MINT_A, amount: '750' }], [
      ACCOUNT,
    ]);
    expect(extractTokenCredits(tx)).toEqual([]);
  });
});

describe('an already-settled payment never looks fulfillable again', () => {
  it('reports DUPLICATE when a different signature is checked against a settled order', async () => {
    harness = createHarness();
    const { latch } = harness;
    await latch.expectPayment({
      id: 'order-settled',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });

    const settled = await latch.settlePayment({
      paymentId: 'order-settled',
      signature: SPL.signature,
    });
    expect(settled.safeToFulfill).toBe(true);

    // A second signature whose ledger data is otherwise a perfect match for
    // this order, so nothing but the settled state can reject it. Without the
    // guard this returns VALID_PAYMENT for an order that is already paid.
    const real = fixtureLookup(SPL.name);
    harness.source.set(ALTERNATE_SIGNATURE, {
      lookup: {
        status: real.status,
        transaction: { ...real.transaction!, signature: ALTERNATE_SIGNATURE },
      },
    });

    const preview = await latch.verifyPayment({
      paymentId: 'order-settled',
      signature: ALTERNATE_SIGNATURE,
    });
    expect(preview.safeToFulfill).toBe(false);
    expect(preview.code).toBe('DUPLICATE');
    expect(preview.checks.duplicate.status).toBe('FAIL');
    expect(preview.checks.duplicate.detail).toContain(SPL.signature);

    // And settlement agrees.
    const attempt = await latch.settlePayment({
      paymentId: 'order-settled',
      signature: ALTERNATE_SIGNATURE,
    });
    expect(attempt.safeToFulfill).toBe(false);
    expect(await harness.store.listEvents()).toHaveLength(1);
  });
});
