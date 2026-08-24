import type { CommitmentLevel } from '../types.js';

/**
 * Wire-shaped Solana RPC data, normalized so that every 64-bit integer is a
 * decimal string.
 *
 * PayLatch deliberately does not pass RPC-client objects into its verification
 * logic. Keeping this boundary at a plain, JSON-round-trippable shape means:
 *
 *  - verification is a pure function that can be unit tested against captured
 *    real responses,
 *  - the RPC client can be swapped without touching the settlement rules,
 *  - fixtures are literally what devnet returned.
 */

export interface RawTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string | null;
  readonly programId?: string | null;
  readonly uiTokenAmount: {
    /** Base units as a decimal string. Never a float. */
    readonly amount: string;
    readonly decimals: number;
  };
}

export interface RawTransactionMeta {
  /** `null` when the transaction succeeded; otherwise the raw error object. */
  readonly err: unknown;
  /** Fee in lamports, decimal string. */
  readonly fee: string;
  /** Native lamport balances before execution, indexed by account key index. */
  readonly preBalances: readonly string[];
  readonly postBalances: readonly string[];
  readonly preTokenBalances?: readonly RawTokenBalance[] | null;
  readonly postTokenBalances?: readonly RawTokenBalance[] | null;
}

export interface RawTransaction {
  readonly signature: string;
  /** Slot as a decimal string. */
  readonly slot: string;
  /** Unix seconds as a decimal string, or null if the node has no block time. */
  readonly blockTime: string | null;
  /**
   * All account keys in index order, including addresses loaded from address
   * lookup tables. `accountIndex` in token balances indexes into this array.
   */
  readonly accountKeys: readonly string[];
  readonly meta: RawTransactionMeta;
}

export interface RawSignatureStatus {
  readonly slot: string;
  /** `null` means the transaction is rooted/finalized. */
  readonly confirmations: number | null;
  readonly err: unknown;
  readonly confirmationStatus: CommitmentLevel | null;
}

/**
 * The combined result of looking a signature up.
 *
 * The two fields are independent on purpose:
 *
 *  - `status === null` means the node has no record of the signature at all.
 *  - `status !== null && transaction === null` means the signature is known but
 *    its transaction is not yet available at `confirmed` commitment, i.e. it is
 *    still only `processed`. That is a PENDING outcome, not NOT_FOUND.
 */
export interface TransactionLookup {
  readonly status: RawSignatureStatus | null;
  readonly transaction: RawTransaction | null;
}

export interface SignatureRef {
  readonly signature: string;
  readonly slot: string;
  readonly blockTime: string | null;
  readonly err: unknown;
}

export interface SignaturesForAddressOptions {
  readonly limit?: number;
  readonly before?: string;
  readonly until?: string;
}

/** Read-only access to the Solana ledger. PayLatch never signs or sends. */
export interface TransactionSource {
  lookupTransaction(signature: string): Promise<TransactionLookup>;
  /**
   * Optional. Required only for `reconcile({ discover: true })`. A source that
   * cannot enumerate history (for example a fixture source) may omit it.
   */
  getSignaturesForAddress?(
    address: string,
    options?: SignaturesForAddressOptions,
  ): Promise<readonly SignatureRef[]>;
}
