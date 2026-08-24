import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { TransactionLookup } from '../../src/solana/types.js';

const FIXTURE_DIR = join(import.meta.dirname, '..', 'fixtures');

export interface CapturedFixture {
  readonly description: string;
  readonly capturedAt: string;
  readonly endpoint: string;
  readonly signature: string;
  readonly lookup: TransactionLookup;
}

/**
 * Load a captured devnet RPC response.
 *
 * Every fixture in `test/fixtures` is a real response from
 * `https://api.devnet.solana.com`, recorded by `scripts/capture-fixtures.ts`.
 * Tests therefore run against shapes and values that actually occurred on
 * chain rather than against hand-written approximations.
 */
export function loadFixture(name: string): CapturedFixture {
  const raw = readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8');
  return JSON.parse(raw) as CapturedFixture;
}

export function fixtureLookup(name: string): TransactionLookup {
  return loadFixture(name).lookup;
}

/**
 * Facts about each fixture, transcribed from the captured ledger data.
 *
 * These are asserted against the fixtures in `credits.test.ts`, so a fixture
 * that is ever re-captured with different contents fails loudly instead of
 * silently weakening the tests that depend on these values.
 */
export const FIXTURES = {
  splFinalized: {
    name: 'spl-transfer-finalized',
    signature: '5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto',
    /** Circle's devnet USDC mint. */
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    ownerRecipient: 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ',
    tokenAccount: '6vJzoQmpEwsFnr7wAoBnzsQpLT7WkCCopD87ae68zyqs',
    amount: 10_000_000n,
    decimals: 6,
  },
  splConfirmed: {
    name: 'spl-transfer-confirmed',
    signature: '3jDRckwMVdfGnd1S7G5spK8kssoeEGdGiVGd6Ccro9JHK7me4b7Tjk3QUNRhweVkMByY1AWu3oWxDPAQEvqWQdbV',
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    ownerRecipient: '5xC59yHe4mEyJrwVx96enqVs6mZTQd2UpX9iLLTHDkpm',
    tokenAccount: 'Bc1updTWmKfZXT3bJ6uE6A1gB4ZWWBpduySCBPi2rMHZ',
    amount: 1_000_000n,
    decimals: 6,
  },
  splFailed: {
    name: 'spl-transfer-failed',
    signature: 'CJZvBjG5hCSAE7swtgwgJgWH6JoMn9duTTa3DA563r7A6KZjx3QVYqvTXJMjJUcBJcXtgyttj47GJ5tXCRkTeFj',
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  },
  nativeTransfer: {
    name: 'native-transfer',
    signature: '4pFgYm2P9EAbxQvkePuVjopKh9oX8b8x8CpS9bvvU6hNua6uXerwMxpTvx7waGx4JzA2sK2EStxeCSbJ9MRdTgw1',
    recipient: '8iVJQkseuaVQESn9ATBP6km7UhYsaTNJnYsqkPmaLdmc',
    lamports: 2_997_290_000n,
  },
  nativeSelfTransfer: {
    name: 'native-self-transfer',
    signature: 'aEJk15hGYJJf1WvPYKztWZjQZtJ16ZJqwWpCAydybbUj5szdwWagHYaACEjsRXoR29ff6Ca3z3SdFK5brCPhwao',
    account: '2Pmk7us6qt6NVzDFomUkxDMAM5eT9kBbVvgFC3jMX93t',
  },
} as const;

/** A syntactically valid signature that has never existed on chain. */
export const UNKNOWN_SIGNATURE =
  '4Uw1i1LZhCJXX8dxyQmqNPvZLcSjBcJUZ7HdnMEEmQzYuBevfCr1SXuJPjKZSXAJ7XkVDJf3ZSDGkGrbWjLYtjkV';
