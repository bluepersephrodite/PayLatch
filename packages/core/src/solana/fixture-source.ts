import type {
  RawTransaction,
  SignatureRef,
  SignaturesForAddressOptions,
  TransactionLookup,
  TransactionSource,
} from './types.js';

export interface FixtureEntry {
  readonly lookup: TransactionLookup;
  /** Addresses whose history should include this signature, for discovery tests. */
  readonly historyFor?: readonly string[];
}

/**
 * A `TransactionSource` backed by captured ledger data instead of a live node.
 *
 * Intended for deterministic tests, including tests written by applications
 * that build on PayLatch. It is exported from the package for that reason.
 */
export class FixtureTransactionSource implements TransactionSource {
  readonly #entries = new Map<string, FixtureEntry>();
  #callCount = 0;

  constructor(entries: Iterable<readonly [string, FixtureEntry]> = []) {
    for (const [signature, entry] of entries) this.#entries.set(signature, entry);
  }

  /** Number of `lookupTransaction` calls, for asserting RPC usage in tests. */
  get lookupCount(): number {
    return this.#callCount;
  }

  set(signature: string, entry: FixtureEntry): this {
    this.#entries.set(signature, entry);
    return this;
  }

  /** Register a transaction that exists and succeeded. */
  setTransaction(
    transaction: RawTransaction,
    confirmationStatus: 'processed' | 'confirmed' | 'finalized' = 'finalized',
    historyFor: readonly string[] = [],
  ): this {
    return this.set(transaction.signature, {
      lookup: {
        status: {
          slot: transaction.slot,
          confirmations: confirmationStatus === 'finalized' ? null : 1,
          err: transaction.meta.err,
          confirmationStatus,
        },
        // A merely processed transaction is not retrievable from an RPC node.
        transaction: confirmationStatus === 'processed' ? null : transaction,
      },
      historyFor,
    });
  }

  async lookupTransaction(signature: string): Promise<TransactionLookup> {
    this.#callCount += 1;
    return this.#entries.get(signature)?.lookup ?? { status: null, transaction: null };
  }

  async getSignaturesForAddress(
    address: string,
    options: SignaturesForAddressOptions = {},
  ): Promise<readonly SignatureRef[]> {
    const refs: SignatureRef[] = [];
    for (const [signature, entry] of this.#entries) {
      if (!(entry.historyFor ?? []).includes(address)) continue;
      const transaction = entry.lookup.transaction;
      refs.push({
        signature,
        slot: transaction?.slot ?? entry.lookup.status?.slot ?? '0',
        blockTime: transaction?.blockTime ?? null,
        err: transaction?.meta.err ?? entry.lookup.status?.err ?? null,
      });
    }
    return options.limit === undefined ? refs : refs.slice(0, options.limit);
  }
}
