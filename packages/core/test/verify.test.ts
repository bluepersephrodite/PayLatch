import { afterEach, describe, expect, it } from 'vitest';

import { NATIVE_SOL_MINT, WRAPPED_SOL_MINT } from '../src/constants.js';
import { CHECK_ORDER } from '../src/types.js';
import { createHarness, type TestHarness } from './helpers/engine.js';
import { FIXTURES, UNKNOWN_SIGNATURE } from './helpers/fixtures.js';

const SPL = FIXTURES.splFinalized;

let harness: TestHarness;
afterEach(async () => {
  await harness?.close();
});

function setup() {
  harness = createHarness();
  return harness;
}

describe('VALID_PAYMENT', () => {
  it('accepts a real finalized SPL transfer with exactly matching expectations', async () => {
    const { latch } = setup();
    const payment = await latch.expectPayment({
      id: 'order-valid',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
      requiredCommitment: 'finalized',
    });

    const result = await latch.verifyPayment({
      paymentId: payment.id,
      signature: SPL.signature,
    });

    expect(result.code).toBe('VALID_PAYMENT');
    expect(result.safeToFulfill).toBe(true);
    expect(result.settlementState).toBe('SETTLED');
    expect(result.observed?.observedAmount).toBe(SPL.amount);
    expect(result.observed?.success).toBe(true);
    expect(result.observed?.confirmationStatus).toBe('finalized');
    for (const name of CHECK_ORDER) {
      expect(['PASS', 'SKIPPED']).toContain(result.checks[name].status);
    }
  });

  it('accepts a payment registered against the token account instead of the wallet', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-ata',
      recipient: SPL.tokenAccount,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-ata',
      signature: SPL.signature,
    });
    expect(result.code).toBe('VALID_PAYMENT');
    expect(result.observed?.recipientCredits[0]?.matchedBy).toBe('tokenAccount');
  });

  it('accepts a real native SOL transfer', async () => {
    const { latch } = setup();
    const fx = FIXTURES.nativeTransfer;
    await latch.expectPayment({
      id: 'order-sol',
      recipient: fx.recipient,
      mint: NATIVE_SOL_MINT,
      amount: fx.lamports,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-sol',
      signature: fx.signature,
    });
    expect(result.code).toBe('VALID_PAYMENT');
    expect(result.observed?.observedAmount).toBe(fx.lamports);
  });

  it('is deterministic across repeated verification', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-deterministic',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const codes = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const result = await latch.verifyPayment({
        paymentId: 'order-deterministic',
        signature: SPL.signature,
      });
      codes.add(result.code);
    }
    expect([...codes]).toEqual(['VALID_PAYMENT']);
  });
});

describe('WRONG_RECIPIENT', () => {
  it('rejects a transfer that credited someone else', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-wrong-recipient',
      recipient: FIXTURES.splConfirmed.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-wrong-recipient',
      signature: SPL.signature,
    });
    expect(result.code).toBe('WRONG_RECIPIENT');
    expect(result.safeToFulfill).toBe(false);
    expect(result.settlementState).toBe('REJECTED');
    expect(result.checks.recipient.status).toBe('FAIL');
    expect(result.message).toContain('no net credit');
  });

  it('rejects a self-transfer that only moved the fee', async () => {
    const { latch } = setup();
    const fx = FIXTURES.nativeSelfTransfer;
    await latch.expectPayment({
      id: 'order-self',
      recipient: fx.account,
      mint: NATIVE_SOL_MINT,
      amount: 5_000n,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-self',
      signature: fx.signature,
    });
    expect(result.code).toBe('WRONG_RECIPIENT');
    expect(result.safeToFulfill).toBe(false);
  });
});

describe('WRONG_MINT', () => {
  it('rejects the right amount of the wrong token', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-wrong-mint',
      recipient: SPL.ownerRecipient,
      // Wrapped SOL, not the USDC that was actually transferred.
      mint: WRAPPED_SOL_MINT,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-wrong-mint',
      signature: SPL.signature,
    });
    expect(result.code).toBe('WRONG_MINT');
    expect(result.safeToFulfill).toBe(false);
    expect(result.checks.recipient.status).toBe('PASS');
    expect(result.checks.mint.status).toBe('FAIL');
    expect(result.message).toContain(SPL.mint);
  });

  it('rejects native SOL expectations satisfied only by an SPL transfer', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-sol-vs-spl',
      recipient: SPL.ownerRecipient,
      mint: NATIVE_SOL_MINT,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-sol-vs-spl',
      signature: SPL.signature,
    });
    expect(result.code).toBe('WRONG_MINT');
  });
});

describe('WRONG_AMOUNT', () => {
  it('rejects an underpayment of a single base unit', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-underpaid',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount + 1n,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-underpaid',
      signature: SPL.signature,
    });
    expect(result.code).toBe('WRONG_AMOUNT');
    expect(result.safeToFulfill).toBe(false);
    expect(result.observed?.observedAmount).toBe(SPL.amount);
  });

  it('rejects an overpayment', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-overpaid',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount - 1n,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-overpaid',
      signature: SPL.signature,
    });
    expect(result.code).toBe('WRONG_AMOUNT');
    expect(result.checks.amount.detail).toContain('more');
  });
});

describe('TRANSACTION_FAILED', () => {
  it('rejects a transaction that failed on chain', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-failed',
      recipient: SPL.ownerRecipient,
      mint: FIXTURES.splFailed.mint,
      amount: 1_000_000n,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-failed',
      signature: FIXTURES.splFailed.signature,
    });
    expect(result.code).toBe('TRANSACTION_FAILED');
    expect(result.safeToFulfill).toBe(false);
    expect(result.settlementState).toBe('REJECTED');
    expect(result.observed?.success).toBe(false);
    expect(result.observed?.err).toEqual({ InstructionError: [0, { Custom: 1 }] });
  });

  it('reports TRANSACTION_FAILED rather than a content mismatch', async () => {
    // Precedence check: a failed transaction rolled everything back, so the
    // recipient/mint/amount checks cannot be evaluated and must not be
    // reported as the reason for rejection.
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-failed-precedence',
      recipient: FIXTURES.splConfirmed.ownerRecipient,
      mint: WRAPPED_SOL_MINT,
      amount: 999_999_999n,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-failed-precedence',
      signature: FIXTURES.splFailed.signature,
    });
    expect(result.code).toBe('TRANSACTION_FAILED');
    expect(result.checks.recipient.status).toBe('UNKNOWN');
    expect(result.checks.amount.status).toBe('UNKNOWN');
  });
});

describe('NOT_CONFIRMED', () => {
  const CONFIRMED = FIXTURES.splConfirmed;

  it('holds a correct payment that has not reached the required finality', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-not-final',
      recipient: CONFIRMED.ownerRecipient,
      mint: CONFIRMED.mint,
      amount: CONFIRMED.amount,
      requiredCommitment: 'finalized',
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-not-final',
      signature: CONFIRMED.signature,
    });
    expect(result.code).toBe('NOT_CONFIRMED');
    expect(result.safeToFulfill).toBe(false);
    // Crucially PENDING, not REJECTED: more confirmations will fix this.
    expect(result.settlementState).toBe('PENDING');
    expect(result.checks.recipient.status).toBe('PASS');
    expect(result.checks.mint.status).toBe('PASS');
    expect(result.checks.amount.status).toBe('PASS');
    expect(result.checks.finality.status).toBe('FAIL');
  });

  it('accepts the same transaction when the policy only requires confirmed', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-confirmed-ok',
      recipient: CONFIRMED.ownerRecipient,
      mint: CONFIRMED.mint,
      amount: CONFIRMED.amount,
      requiredCommitment: 'confirmed',
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-confirmed-ok',
      signature: CONFIRMED.signature,
    });
    expect(result.code).toBe('VALID_PAYMENT');
    expect(result.safeToFulfill).toBe(true);
  });
});

describe('NOT_FOUND', () => {
  it('reports a signature the node has never seen', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-missing',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-missing',
      signature: UNKNOWN_SIGNATURE,
    });
    expect(result.code).toBe('NOT_FOUND');
    expect(result.safeToFulfill).toBe(false);
    // Retryable: the transaction may simply not have propagated yet.
    expect(result.settlementState).toBe('PENDING');
    expect(result.observed).toBeNull();
  });
});

describe('REFERENCE_MISMATCH', () => {
  it('rejects a transaction that does not carry the expected reference key', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-ref-missing',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
      reference: WRAPPED_SOL_MINT,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-ref-missing',
      signature: SPL.signature,
    });
    expect(result.code).toBe('REFERENCE_MISMATCH');
    expect(result.checks.reference.status).toBe('FAIL');
  });

  it('passes when the reference key is present among the account keys', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-ref-present',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
      // The mint account is genuinely one of the transaction's account keys.
      reference: SPL.mint,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-ref-present',
      signature: SPL.signature,
    });
    expect(result.code).toBe('VALID_PAYMENT');
    expect(result.checks.reference.status).toBe('PASS');
  });

  it('skips the check when no reference is registered', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-no-ref',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-no-ref',
      signature: SPL.signature,
    });
    expect(result.checks.reference.status).toBe('SKIPPED');
  });
});

describe('result shape', () => {
  it('always explains every check in human-readable text', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-shape',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    const result = await latch.verifyPayment({
      paymentId: 'order-shape',
      signature: SPL.signature,
    });
    for (const name of CHECK_ORDER) {
      expect(result.checks[name].detail.length).toBeGreaterThan(10);
    }
    expect(result.message.length).toBeGreaterThan(10);
    expect(result.expected.amount).toBe(SPL.amount);
    expect(new Date(result.checkedAt).toString()).not.toBe('Invalid Date');
  });

  it('does not change settlement state', async () => {
    const { latch } = setup();
    await latch.expectPayment({
      id: 'order-readonly',
      recipient: SPL.ownerRecipient,
      mint: SPL.mint,
      amount: SPL.amount,
    });
    await latch.verifyPayment({ paymentId: 'order-readonly', signature: SPL.signature });
    const payment = await latch.getPayment('order-readonly');
    expect(payment?.status).toBe('PENDING');
    expect(payment?.signature).toBeNull();
    expect(await latch.listEvents()).toEqual([]);
  });
});
