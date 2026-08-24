import { afterEach, describe, expect, it } from 'vitest';

import { formatBaseUnits, toBaseUnits } from '../src/amount.js';
import { NATIVE_SOL_MINT } from '../src/constants.js';
import { InvalidInputError, PaymentNotFoundError } from '../src/errors.js';
import { toJson } from '../src/json.js';
import { satisfiesCommitment } from '../src/solana/commitment.js';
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

const validInput = {
  recipient: SPL.ownerRecipient,
  mint: SPL.mint,
  amount: SPL.amount,
};

describe('expectPayment validation', () => {
  it('rejects a recipient that is not a Solana address', async () => {
    const { latch } = setup();
    await expect(
      latch.expectPayment({ ...validInput, recipient: 'not-an-address' }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('rejects a mint that is not a Solana address', async () => {
    const { latch } = setup();
    await expect(latch.expectPayment({ ...validInput, mint: 'USDC' })).rejects.toThrow(
      /not a valid Solana address/,
    );
  });

  it('rejects a fractional amount instead of silently truncating it', async () => {
    const { latch } = setup();
    await expect(latch.expectPayment({ ...validInput, amount: 10.5 })).rejects.toThrow(
      /integer in base units/,
    );
  });

  it('rejects a zero or negative amount', async () => {
    const { latch } = setup();
    await expect(latch.expectPayment({ ...validInput, amount: 0n })).rejects.toThrow(
      /greater than zero/,
    );
    await expect(latch.expectPayment({ ...validInput, amount: -1n })).rejects.toThrow(
      /must not be negative/,
    );
  });

  it('rejects a number amount above the safe integer range', async () => {
    const { latch } = setup();
    await expect(
      latch.expectPayment({ ...validInput, amount: 2 ** 53 + 2 }),
    ).rejects.toThrow(/MAX_SAFE_INTEGER/);
  });

  it('rejects the processed commitment because contents cannot be verified there', async () => {
    const { latch } = setup();
    await expect(
      latch.expectPayment({ ...validInput, requiredCommitment: 'processed' }),
    ).rejects.toThrow(/cannot be retrieved/);
  });

  it('rejects an invalid reference key', async () => {
    const { latch } = setup();
    await expect(
      latch.expectPayment({ ...validInput, reference: 'nope' }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('defaults to finalized and generates an id', async () => {
    const { latch } = setup();
    const payment = await latch.expectPayment(validInput);
    expect(payment.requiredCommitment).toBe('finalized');
    expect(payment.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(payment.status).toBe('PENDING');
    expect(payment.signature).toBeNull();
    expect(payment.settledAt).toBeNull();
    expect(new Date(payment.createdAt).toString()).not.toBe('Invalid Date');
  });

  it('accepts native SOL as a mint sentinel', async () => {
    const { latch } = setup();
    const payment = await latch.expectPayment({ ...validInput, mint: NATIVE_SOL_MINT });
    expect(payment.mint).toBe(NATIVE_SOL_MINT);
  });
});

describe('lookup errors', () => {
  it('throws for an unknown payment id', async () => {
    const { latch } = setup();
    await expect(
      latch.verifyPayment({ paymentId: 'nope', signature: SPL.signature }),
    ).rejects.toBeInstanceOf(PaymentNotFoundError);
    expect(await latch.getPayment('nope')).toBeNull();
  });

  it('throws for a malformed signature', async () => {
    const { latch } = setup();
    await latch.expectPayment({ ...validInput, id: 'order-badsig' });
    await expect(
      latch.verifyPayment({ paymentId: 'order-badsig', signature: 'abc' }),
    ).rejects.toThrow(/not a valid Solana transaction signature/);
  });
});

describe('payment listing and cancellation', () => {
  it('filters by status', async () => {
    const { latch } = setup();
    await latch.expectPayment({ ...validInput, id: 'order-1' });
    await latch.expectPayment({ ...validInput, id: 'order-2' });
    await latch.settlePayment({ paymentId: 'order-1', signature: SPL.signature });

    expect((await latch.listPayments({ status: 'PENDING' })).map((p) => p.id)).toEqual(['order-2']);
    expect((await latch.listPayments({ status: 'SETTLED' })).map((p) => p.id)).toEqual(['order-1']);
  });

  it('prevents settlement of a canceled payment', async () => {
    const { latch } = setup();
    await latch.expectPayment({ ...validInput, id: 'order-cancel' });
    const canceled = await latch.cancelPayment('order-cancel');
    expect(canceled.status).toBe('CANCELED');

    const result = await latch.settlePayment({
      paymentId: 'order-cancel',
      signature: SPL.signature,
    });
    expect(result.safeToFulfill).toBe(false);
    expect(result.code).toBe('PAYMENT_NOT_PENDING');
  });
});

describe('base unit arithmetic', () => {
  it('parses amounts without floating point', () => {
    expect(toBaseUnits('1000000')).toBe(1_000_000n);
    expect(toBaseUnits(1_000_000)).toBe(1_000_000n);
    expect(toBaseUnits(1_000_000n)).toBe(1_000_000n);
    expect(() => toBaseUnits('1.5')).toThrow(InvalidInputError);
    expect(() => toBaseUnits('  ')).toThrow(InvalidInputError);
  });

  it('formats base units exactly', () => {
    expect(formatBaseUnits(10_000_000n, 6)).toBe('10');
    expect(formatBaseUnits(1n, 6)).toBe('0.000001');
    expect(formatBaseUnits(1_234_567n, 6)).toBe('1.234567');
    expect(formatBaseUnits(1_000_000n, 0)).toBe('1000000');
    expect(formatBaseUnits(2_997_290_000n, 9)).toBe('2.99729');
    // Exactness at a magnitude where a double would already have lost digits.
    expect(formatBaseUnits(18_446_744_073_709_551_615n, 9)).toBe('18446744073.709551615');
  });
});

describe('commitment ranking', () => {
  it('orders processed below confirmed below finalized', () => {
    expect(satisfiesCommitment('finalized', 'confirmed')).toBe(true);
    expect(satisfiesCommitment('confirmed', 'confirmed')).toBe(true);
    expect(satisfiesCommitment('processed', 'confirmed')).toBe(false);
    expect(satisfiesCommitment('confirmed', 'finalized')).toBe(false);
    expect(satisfiesCommitment(null, 'confirmed')).toBe(false);
  });
});

describe('JSON serialization', () => {
  it('serializes results containing bigint amounts', async () => {
    const { latch } = setup();
    await latch.expectPayment({ ...validInput, id: 'order-json' });
    const result = await latch.verifyPayment({
      paymentId: 'order-json',
      signature: SPL.signature,
    });
    expect(() => JSON.stringify(result)).toThrow(TypeError);
    const encoded = toJson(result);
    const decoded = JSON.parse(encoded) as { expected: { amount: string } };
    expect(decoded.expected.amount).toBe(SPL.amount.toString());
  });

  it('serializes a NOT_FOUND result', async () => {
    const { latch } = setup();
    await latch.expectPayment({ ...validInput, id: 'order-json-missing' });
    const result = await latch.verifyPayment({
      paymentId: 'order-json-missing',
      signature: UNKNOWN_SIGNATURE,
    });
    expect(() => toJson(result)).not.toThrow();
  });
});
