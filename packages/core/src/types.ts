/**
 * Core domain types for PayLatch.
 *
 * Amounts are always expressed in integer base units (`bigint`). Floating point
 * is never used for token amounts anywhere in this package.
 */

/** Solana commitment levels, ordered from weakest to strongest. */
export type CommitmentLevel = 'processed' | 'confirmed' | 'finalized';

/**
 * Persisted lifecycle of an expected payment.
 *
 * A failed verification attempt does NOT move a payment out of `PENDING`: the
 * customer may still pay correctly with a different transaction. Rejection is a
 * property of a (payment, signature) attempt, not of the payment itself. See
 * {@link SettlementState}.
 */
export type PaymentStatus = 'PENDING' | 'SETTLED' | 'EXPIRED' | 'CANCELED';

/** The decision produced by a single verification/settlement attempt. */
export type SettlementState = 'PENDING' | 'SETTLED' | 'REJECTED';

/**
 * Normalized, machine-readable verification outcomes.
 *
 * Exactly one code is returned per attempt, chosen by a fixed precedence so the
 * same inputs always produce the same code. See `CODE_PRECEDENCE` in
 * `verify.ts`.
 */
export type VerificationCode =
  /** All checks passed and the payment may be settled. */
  | 'VALID_PAYMENT'
  /** Transaction is on chain and correct, but has not reached the required commitment yet. */
  | 'NOT_CONFIRMED'
  /** The expected recipient did not receive anything in this transaction. */
  | 'WRONG_RECIPIENT'
  /** The recipient was credited, but with a different token mint. */
  | 'WRONG_MINT'
  /** The recipient was credited with the right mint, but not the expected amount. */
  | 'WRONG_AMOUNT'
  /** The transaction exists on chain but executed with an error. */
  | 'TRANSACTION_FAILED'
  /** This signature has already been consumed by a settlement. */
  | 'DUPLICATE'
  /** No such transaction is known to the RPC node. */
  | 'NOT_FOUND'
  /** A `reference` key was required but is not present in the transaction. */
  | 'REFERENCE_MISMATCH'
  /** The expected payment is expired or canceled and cannot be settled. */
  | 'PAYMENT_NOT_PENDING';

/** Result of one individual check. */
export type CheckStatus = 'PASS' | 'FAIL' | 'SKIPPED' | 'UNKNOWN';

export interface Check {
  readonly status: CheckStatus;
  /** Human-readable explanation of why the check passed, failed or was skipped. */
  readonly detail: string;
}

/** The full check matrix. Every check is always present. */
export interface PaymentChecks {
  readonly transactionFound: Check;
  readonly transactionSucceeded: Check;
  readonly recipient: Check;
  readonly mint: Check;
  readonly amount: Check;
  readonly reference: Check;
  readonly finality: Check;
  readonly duplicate: Check;
}

export const CHECK_ORDER = [
  'transactionFound',
  'transactionSucceeded',
  'recipient',
  'mint',
  'amount',
  'reference',
  'finality',
  'duplicate',
] as const satisfies readonly (keyof PaymentChecks)[];

export type CheckName = (typeof CHECK_ORDER)[number];

/** How an observed credit was attributed to the expected recipient. */
export type CreditMatch = 'owner' | 'tokenAccount' | 'native';

/** A net balance increase observed inside a transaction. */
export interface ObservedCredit {
  /** SPL mint address, or `NATIVE_SOL_MINT` for native SOL. */
  readonly mint: string;
  /** The account that was credited (a token account for SPL, a wallet for native SOL). */
  readonly account: string;
  /** Owner of the token account. Equals `account` for native SOL. */
  readonly owner: string | null;
  /** Net increase in base units. Only positive deltas are reported as credits. */
  readonly amount: bigint;
  readonly decimals: number;
  /** Owning token program, or the system program for native SOL. */
  readonly programId: string;
  readonly matchedBy: CreditMatch;
}

/** What PayLatch actually observed on chain for a signature. */
export interface ObservedTransaction {
  readonly signature: string;
  readonly slot: bigint;
  readonly blockTime: number | null;
  readonly success: boolean;
  /** Raw transaction error, JSON-serializable. `null` when the transaction succeeded. */
  readonly err: unknown;
  readonly fee: bigint;
  readonly confirmationStatus: CommitmentLevel | null;
  /** Number of confirmations; `null` means finalized/rooted. */
  readonly confirmations: number | null;
  /** Every credit observed for the expected recipient, across all mints. */
  readonly recipientCredits: readonly ObservedCredit[];
  /** The subset of `recipientCredits` whose mint equals the expected mint. */
  readonly matchedMintCredits: readonly ObservedCredit[];
  /**
   * Total base units credited to the recipient in the expected mint, summed
   * across every matching token account. A payment split across two accounts
   * owned by the same recipient is therefore measured correctly.
   */
  readonly observedAmount: bigint;
  /** All account keys referenced by the transaction, including lookup-table addresses. */
  readonly accountKeys: readonly string[];
}

/** Summary of what was expected, echoed back on every result. */
export interface ExpectedSummary {
  readonly paymentId: string;
  readonly recipient: string;
  readonly mint: string;
  readonly amount: bigint;
  readonly requiredCommitment: CommitmentLevel;
  readonly reference: string | null;
}

/**
 * The outcome of verifying one signature against one expected payment.
 *
 * `verifyPayment()` never changes state. `safeToFulfill` on a `VerificationResult`
 * is an advisory preview meaning "this would settle if attempted now". Business
 * fulfillment must be gated on {@link SettlementResult.safeToFulfill}, which is
 * true only for the single call that acquires the settlement latch.
 */
export interface VerificationResult {
  readonly paymentId: string;
  readonly signature: string;
  readonly code: VerificationCode;
  readonly safeToFulfill: boolean;
  readonly settlementState: SettlementState;
  readonly message: string;
  readonly checks: PaymentChecks;
  readonly observed: ObservedTransaction | null;
  readonly expected: ExpectedSummary;
  /** ISO-8601 timestamp of when this verification ran. */
  readonly checkedAt: string;
}

/** Why a settlement attempt did or did not apply a state transition. */
export type SettlementOutcome =
  /** This call acquired the latch. Exactly one call per payment ever returns this. */
  | 'APPLIED'
  /** Verification did not pass; no transition was attempted. */
  | 'NOT_APPLIED'
  /** The payment was already settled by this same signature. */
  | 'ALREADY_SETTLED'
  /** The payment was already settled by a different signature. */
  | 'ALREADY_SETTLED_OTHER_SIGNATURE'
  /** This signature was already consumed by a different payment. */
  | 'SIGNATURE_ALREADY_USED'
  /** The payment is expired or canceled. */
  | 'PAYMENT_NOT_PENDING';

/**
 * The result of `settlePayment()`.
 *
 * `safeToFulfill` is true only when `outcome === 'APPLIED'`, i.e. only for the
 * one call that moved the payment from PENDING to SETTLED. Every repeat call
 * returns false. This is the property that makes fulfillment exactly-once.
 */
export interface SettlementResult {
  readonly paymentId: string;
  readonly signature: string;
  readonly outcome: SettlementOutcome;
  readonly safeToFulfill: boolean;
  readonly settlementState: SettlementState;
  readonly code: VerificationCode;
  readonly message: string;
  readonly verification: VerificationResult;
  /** The payment record as it stands after this call. */
  readonly payment: PaymentRecord;
  /** The settlement event created by this call, when it applied. */
  readonly event: SettlementEvent | null;
}

/** A registered expectation of an incoming payment. */
export interface PaymentRecord {
  /** Caller-supplied order ID, unique per store. */
  readonly id: string;
  /** Expected recipient: a wallet owner address, or an explicit token account. */
  readonly recipient: string;
  /** Expected SPL mint, or `NATIVE_SOL_MINT` for native SOL. */
  readonly mint: string;
  /** Expected amount in integer base units. */
  readonly amount: bigint;
  readonly requiredCommitment: CommitmentLevel;
  /** Optional Solana Pay style reference key used for discovery and matching. */
  readonly reference: string | null;
  readonly status: PaymentStatus;
  /** Signature that settled this payment. */
  readonly signature: string | null;
  /** Signature supplied by the client before verification, used by reconcile(). */
  readonly candidateSignature: string | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly settledAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastOutcome: VerificationCode | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface ExpectPaymentInput {
  /** Order ID. Generated when omitted. Registering the same ID twice throws. */
  readonly id?: string;
  readonly recipient: string;
  readonly mint: string;
  /** Base units. Accepts `bigint`, an integer `number`, or a decimal string. */
  readonly amount: bigint | number | string;
  /** Defaults to `finalized`. */
  readonly requiredCommitment?: CommitmentLevel;
  readonly reference?: string | null;
  readonly expiresAt?: Date | string | null;
  readonly metadata?: Record<string, unknown>;
}

/**
 * An append-only settlement event.
 *
 * Events exist so that downstream delivery (webhooks, queues, fulfillment jobs)
 * can be driven from a durable log rather than from the return value of a
 * function call. `idempotencyKey` is unique per store, so a settlement can
 * produce at most one event no matter how many times settlement is attempted.
 */
export interface SettlementEvent {
  readonly id: number;
  readonly paymentId: string;
  readonly type: 'payment.settled';
  readonly idempotencyKey: string;
  readonly signature: string;
  readonly amount: bigint;
  readonly mint: string;
  readonly recipient: string;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

/** An append-only record of one verification attempt, for audit and debugging. */
export interface AttemptRecord {
  readonly id: number;
  readonly paymentId: string;
  readonly signature: string;
  readonly code: VerificationCode;
  readonly safeToFulfill: boolean;
  readonly createdAt: string;
}
