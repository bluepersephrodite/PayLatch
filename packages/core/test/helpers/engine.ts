import { PayLatch, type PayLatchOptions } from '../../src/engine.js';
import { FixtureTransactionSource } from '../../src/solana/fixture-source.js';
import { SqlitePaymentStore } from '../../src/store/sqlite.js';
import type { PaymentStore } from '../../src/store/types.js';
import { fixtureLookup } from './fixtures.js';

const ALL_FIXTURES = [
  'spl-transfer-finalized',
  'spl-transfer-confirmed',
  'spl-transfer-failed',
  'native-transfer',
  'native-self-transfer',
] as const;

/** A fixture source preloaded with every captured devnet transaction. */
export function createFixtureSource(): FixtureTransactionSource {
  const source = new FixtureTransactionSource();
  for (const name of ALL_FIXTURES) {
    const fixture = fixtureLookup(name);
    const signature =
      fixture.transaction?.signature ??
      (() => {
        throw new Error(`fixture ${name} has no transaction`);
      })();
    source.set(signature, { lookup: fixture });
  }
  return source;
}

export interface TestHarness {
  readonly latch: PayLatch;
  readonly store: PaymentStore;
  readonly source: FixtureTransactionSource;
  close(): Promise<void>;
}

/**
 * Build an engine backed by a real SQLite store and captured devnet data.
 *
 * The store is the production `SqlitePaymentStore`, opened in-memory. There is
 * no test double for persistence: the transactional guarantees under test are
 * the ones the real implementation provides.
 */
export function createHarness(
  overrides: Partial<Omit<PayLatchOptions, 'store' | 'source'>> & {
    store?: PaymentStore;
    source?: FixtureTransactionSource;
  } = {},
): TestHarness {
  const store = overrides.store ?? new SqlitePaymentStore(':memory:');
  const source = overrides.source ?? createFixtureSource();
  const latch = new PayLatch({
    store,
    source,
    defaultCommitment: overrides.defaultCommitment ?? 'finalized',
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
    ...(overrides.generateId !== undefined ? { generateId: overrides.generateId } : {}),
  });
  return {
    latch,
    store,
    source,
    close: () => store.close(),
  };
}
