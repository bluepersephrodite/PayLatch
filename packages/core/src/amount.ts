import { InvalidInputError } from './errors.js';

/**
 * Coerce a caller-supplied amount to integer base units.
 *
 * Accepts `bigint`, a safe integer `number`, or a decimal string. Rejects
 * floats, negatives and non-integers outright: silently truncating a token
 * amount is a correctness bug, not something to paper over.
 */
export function toBaseUnits(value: bigint | number | string, label = 'amount'): bigint {
  if (typeof value === 'bigint') {
    assertNonNegative(value, label);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new InvalidInputError(
        `${label} must be an integer in base units, received ${value}. ` +
          'Convert decimal token amounts to base units before calling PayLatch.',
      );
    }
    if (!Number.isSafeInteger(value)) {
      throw new InvalidInputError(
        `${label} ${value} exceeds Number.MAX_SAFE_INTEGER; pass a bigint or a decimal string instead.`,
      );
    }
    const asBigInt = BigInt(value);
    assertNonNegative(asBigInt, label);
    return asBigInt;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidInputError(
      `${label} must be a non-negative integer string in base units, received "${value}".`,
    );
  }
  return BigInt(trimmed);
}

function assertNonNegative(value: bigint, label: string): void {
  if (value < 0n) {
    throw new InvalidInputError(`${label} must not be negative, received ${value.toString()}.`);
  }
}

/**
 * Format base units for display only.
 *
 * Uses integer arithmetic throughout; never converts through a float.
 */
export function formatBaseUnits(amount: bigint, decimals: number): string {
  if (decimals === 0) return amount.toString();
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const fraction = (abs % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  const body = fraction.length > 0 ? `${whole.toString()}.${fraction}` : whole.toString();
  return negative ? `-${body}` : body;
}
