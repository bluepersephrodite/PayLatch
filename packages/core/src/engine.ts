import { isAddress, isSignature } from '@solana/kit';

import { toBaseUnits } from './amount.js';
import { InvalidInputError, PaymentNotFoundError, UnsupportedOperationError } from './errors.js';
import { candidateDiscoveryAddresses } from './solana/discovery.js';
import type { SignatureRef, TransactionSource } from './solana/types.js';
import type { PaymentStore, SettleOutcome } from './store/types.js';
import type {
  CommitmentLevel,
  ExpectPaymentInput,
  PaymentRecord,
  SettlementEvent,
  SettlementOutcome,
  SettlementResult,
  SettlementState,
  VerificationCode,
  VerificationResult,
} from './types.js';
import { verifyTransaction, type DuplicateState } from './verify.js';

export interface PayLatchOptions {
  readonly store: PaymentStore;
  readonly source: TransactionSource;
  /** Injectable clock, for deterministic tests. */
  readonly now?: () => Date;
  /** Applied when `expectPayment` does not specify one. Defaults to `finalized`. */
  readonly defaultCommitment?: CommitmentLevel;
  /** Injectable ID generator. Defaults to `crypto.randomUUID`. */
  readonly generateId?: () => string;
}

export interface VerifyPaymentInput {
  readonly paymentId: string;
  readonly signature: string;
}

export interface ReconcileOptions {
  /** Restrict reconciliation to these payment IDs. Defaults to all PENDING payments. */
  readonly paymentIds?: readonly string[];
  /** Maximum number of payments to process in this pass. Default 100. */
  readonly limit?: number;
  /**
   * Search recipient/reference history for candidate signatures. Requires a
   * source implementing `getSignaturesForAddress`. Default true when supported.
   */
  readonly discover?: boolean;
  /** Maximum candidate signatures to verify per payment. Default 20. */
  readonly maxCandidatesPerPayment?: number;
  /** Move PENDING payments past `expiresAt` to EXPIRED. Default true. */
  readonly expire?: boolean;
  /**
   * Tolerance in seconds when discarding signatures older than the payment.
   * Absorbs clock skew between the caller and the validator. Default 120.
   */
  readonly clockSkewSeconds?: number;
}

export interface ReconcileSettledEntry {
  readonly paymentId: string;
  readonly signature: string;
  readonly event: SettlementEvent | null;
}

export interface ReconcilePendingEntry {
  readonly paymentId: string;
  readonly code: VerificationCode | null;
  readonly candidatesChecked: number;
  readonly message: string;
}

export interface ReconcileReport {
  readonly checked: number;
  readonly settled: readonly ReconcileSettledEntry[];
  readonly stillPending: readonly ReconcilePendingEntry[];
  readonly expired: readonly string[];
  readonly errors: readonly { readonly paymentId: string; readonly message: string }[];
  readonly startedAt: string;
  readonly finishedAt: string;
}

/**
 * The PayLatch settlement engine.
 *
 * Turns an onchain Solana transaction into a single, durable, exactly-once
 * authorization to perform a business action.
 *
 * The engine is read-only with respect to Solana: it never builds, signs or
 * sends a transaction and never handles a private key.
 */
export class PayLatch {
  readonly #store: PaymentStore;
  readonly #source: TransactionSource;
  readonly #now: () => Date;
  readonly #defaultCommitment: CommitmentLevel;
  readonly #generateId: () => string;

  constructor(options: PayLatchOptions) {
    this.#store = options.store;
    this.#source = options.source;
    this.#now = options.now ?? (() => new Date());
    this.#defaultCommitment = options.defaultCommitment ?? 'finalized';
    this.#generateId = options.generateId ?? (() => crypto.randomUUID());
  }

  get store(): PaymentStore {
    return this.#store;
  }

  /**
   * Register an expectation of an incoming payment.
   *
   * Nothing is checked on chain here; this only records what a valid payment
   * must look like so that later verification is a deterministic comparison.
   */
  async expectPayment(input: ExpectPaymentInput): Promise<PaymentRecord> {
    const id = input.id ?? this.#generateId();
    if (id.trim().length === 0) throw new InvalidInputError('Payment id must not be empty.');

    assertAddress(input.recipient, 'recipient');
    assertAddress(input.mint, 'mint');
    if (input.reference != null) assertAddress(input.reference, 'reference');

    const amount = toBaseUnits(input.amount, 'amount');
    if (amount === 0n) {
      throw new InvalidInputError('amount must be greater than zero.');
    }

    const requiredCommitment = input.requiredCommitment ?? this.#defaultCommitment;
    if (requiredCommitment === 'processed') {
      throw new InvalidInputError(
        'requiredCommitment "processed" is not accepted: a processed-only transaction cannot be ' +
          'retrieved from an RPC node, so its recipient, mint and amount cannot be verified at all. ' +
          'Use "confirmed" or "finalized".',
      );
    }
    if (requiredCommitment !== 'confirmed' && requiredCommitment !== 'finalized') {
      throw new InvalidInputError(
        `Unknown requiredCommitment "${String(requiredCommitment)}". Use "confirmed" or "finalized".`,
      );
    }

    const createdAt = this.#now().toISOString();
    const record: PaymentRecord = {
      id,
      recipient: input.recipient,
      mint: input.mint,
      amount,
      requiredCommitment,
      reference: input.reference ?? null,
      status: 'PENDING',
      signature: null,
      candidateSignature: null,
      createdAt,
      expiresAt: normalizeTimestamp(input.expiresAt),
      settledAt: null,
      lastCheckedAt: null,
      lastOutcome: null,
      metadata: input.metadata ?? {},
    };
    return this.#store.createPayment(record);
  }

  async getPayment(paymentId: string): Promise<PaymentRecord | null> {
    return this.#store.getPayment(paymentId);
  }

  async listPayments(...args: Parameters<PaymentStore['listPayments']>): Promise<PaymentRecord[]> {
    return this.#store.listPayments(...args);
  }

  /**
   * Record the signature a client claims paid this order.
   *
   * Storing the candidate is what makes recovery possible: if the process dies
   * between submission and verification, `reconcile()` still knows which
   * signature to re-check.
   */
  async attachSignature(paymentId: string, signature: string): Promise<PaymentRecord> {
    assertSignature(signature);
    await this.#requirePayment(paymentId);
    return this.#store.setCandidateSignature(paymentId, signature);
  }

  async cancelPayment(paymentId: string): Promise<PaymentRecord> {
    await this.#requirePayment(paymentId);
    return this.#store.cancelPayment(paymentId, this.#now().toISOString());
  }

  /**
   * Check a signature against an expected payment without changing any
   * settlement state.
   *
   * `safeToFulfill` here is an advisory preview meaning "this would settle if
   * attempted now". It is not an authorization. Business fulfillment must be
   * gated on `settlePayment()`, which is the only call that can acquire the
   * latch.
   */
  async verifyPayment(input: VerifyPaymentInput): Promise<VerificationResult> {
    const { result } = await this.#verify(input.paymentId, input.signature);
    return result;
  }

  /**
   * Verify a signature and, if it is valid, atomically settle the payment.
   *
   * Exactly one call in the lifetime of a payment returns
   * `safeToFulfill: true`. Every repeat, retry, replay or concurrent duplicate
   * returns false with `outcome` explaining why. Callers should perform their
   * business action if and only if `safeToFulfill` is true.
   */
  async settlePayment(input: VerifyPaymentInput): Promise<SettlementResult> {
    const { result, duplicate, payment } = await this.#verify(input.paymentId, input.signature);
    const checkedAt = result.checkedAt;

    if (result.code !== 'VALID_PAYMENT') {
      const outcome: SettlementOutcome =
        duplicate.kind === 'SAME_PAYMENT'
          ? 'ALREADY_SETTLED'
          : duplicate.kind === 'OTHER_PAYMENT'
            ? 'SIGNATURE_ALREADY_USED'
            : result.code === 'PAYMENT_NOT_PENDING'
              ? 'PAYMENT_NOT_PENDING'
              : 'NOT_APPLIED';

      const updated = await this.#recordAttempt(payment, input.signature, result, checkedAt);
      return {
        paymentId: payment.id,
        signature: input.signature,
        outcome,
        safeToFulfill: false,
        settlementState: settlementStateForOutcome(outcome, result.settlementState),
        code: result.code,
        message: result.message,
        verification: result,
        payment: updated,
        event: null,
      };
    }

    const observed = result.observed;
    const settleOutcome: SettleOutcome = await this.#store.settle({
      paymentId: payment.id,
      signature: input.signature,
      amount: payment.amount,
      mint: payment.mint,
      recipient: payment.recipient,
      slot: observed?.slot.toString() ?? '0',
      settledAt: checkedAt,
    });

    const applied = settleOutcome.kind === 'APPLIED';
    const outcome = settlementOutcomeFromStore(settleOutcome.kind);
    const code: VerificationCode = applied ? 'VALID_PAYMENT' : storeOutcomeCode(settleOutcome.kind);

    await this.#store.recordAttempt({
      paymentId: payment.id,
      signature: input.signature,
      code,
      safeToFulfill: applied,
      createdAt: checkedAt,
    });

    return {
      paymentId: payment.id,
      signature: input.signature,
      outcome,
      safeToFulfill: applied,
      settlementState: settlementStateForOutcome(outcome, result.settlementState),
      code,
      message: applied
        ? result.message
        : storeOutcomeMessage(settleOutcome, payment.id, input.signature),
      verification: applied ? result : { ...result, code, safeToFulfill: false },
      payment: settleOutcome.payment,
      event: settleOutcome.kind === 'APPLIED' ? settleOutcome.event : null,
    };
  }

  /**
   * Re-check unresolved expected payments against the ledger.
   *
   * This is the recovery path after a restart or an outage: expected payments
   * live in durable storage, so the ledger can be consulted again at any later
   * time and the payment driven to its correct settlement state.
   *
   * Candidate signatures come from two sources: the signature a client already
   * attached, and, when the source supports history queries, a scan of the
   * addresses that a matching payment must have touched.
   */
  async reconcile(options: ReconcileOptions = {}): Promise<ReconcileReport> {
    const startedAt = this.#now().toISOString();
    const limit = options.limit ?? 100;
    const maxCandidates = options.maxCandidatesPerPayment ?? 20;
    const clockSkewSeconds = options.clockSkewSeconds ?? 120;
    const canDiscover = typeof this.#source.getSignaturesForAddress === 'function';
    const discover = options.discover ?? canDiscover;
    if (discover && !canDiscover) {
      throw new UnsupportedOperationError(
        'reconcile({ discover: true }) requires a TransactionSource implementing getSignaturesForAddress().',
      );
    }

    const payments = await this.#reconcileTargets(options, limit);

    const settled: ReconcileSettledEntry[] = [];
    const stillPending: ReconcilePendingEntry[] = [];
    const expired: string[] = [];
    const errors: { paymentId: string; message: string }[] = [];
    let checked = 0;

    for (const payment of payments) {
      checked += 1;
      try {
        if (
          (options.expire ?? true) &&
          payment.status === 'PENDING' &&
          payment.expiresAt !== null &&
          Date.parse(payment.expiresAt) <= this.#now().getTime()
        ) {
          await this.#store.markExpired(payment.id, this.#now().toISOString());
          expired.push(payment.id);
          continue;
        }
        if (payment.status !== 'PENDING') continue;

        const candidates = await this.#candidateSignatures(payment, discover, maxCandidates, clockSkewSeconds);
        if (candidates.length === 0) {
          stillPending.push({
            paymentId: payment.id,
            code: null,
            candidatesChecked: 0,
            message:
              'No candidate signature is known for this payment and none was discovered on chain.',
          });
          continue;
        }

        let lastCode: VerificationCode | null = null;
        let lastMessage = '';
        let didSettle = false;
        for (const signature of candidates) {
          const outcome = await this.settlePayment({ paymentId: payment.id, signature });
          lastCode = outcome.code;
          lastMessage = outcome.message;
          if (outcome.outcome === 'APPLIED') {
            settled.push({ paymentId: payment.id, signature, event: outcome.event });
            didSettle = true;
            break;
          }
          if (outcome.outcome === 'ALREADY_SETTLED' || outcome.outcome === 'ALREADY_SETTLED_OTHER_SIGNATURE') {
            didSettle = true;
            break;
          }
        }
        if (!didSettle) {
          stillPending.push({
            paymentId: payment.id,
            code: lastCode,
            candidatesChecked: candidates.length,
            message: lastMessage,
          });
        }
      } catch (error) {
        errors.push({
          paymentId: payment.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      checked,
      settled,
      stillPending,
      expired,
      errors,
      startedAt,
      finishedAt: this.#now().toISOString(),
    };
  }

  async listEvents(
    ...args: Parameters<PaymentStore['listEvents']>
  ): Promise<SettlementEvent[]> {
    return this.#store.listEvents(...args);
  }

  async markEventDelivered(eventId: number): Promise<void> {
    return this.#store.markEventDelivered(eventId, this.#now().toISOString());
  }

  async close(): Promise<void> {
    return this.#store.close();
  }

  // --- internals ------------------------------------------------------------

  async #verify(
    paymentId: string,
    signature: string,
  ): Promise<{ result: VerificationResult; duplicate: DuplicateState; payment: PaymentRecord }> {
    assertSignature(signature);
    const payment = await this.#requirePayment(paymentId);
    const lookup = await this.#source.lookupTransaction(signature);
    const duplicate = await this.#resolveDuplicate(payment, signature);
    const result = verifyTransaction({
      expected: payment,
      signature,
      lookup,
      duplicate,
      now: this.#now(),
    });
    return { result, duplicate, payment };
  }

  async #resolveDuplicate(payment: PaymentRecord, signature: string): Promise<DuplicateState> {
    const settlement = await this.#store.getSettlementBySignature(signature);
    if (settlement === null) return { kind: 'NONE' };
    if (settlement.paymentId === payment.id) {
      return { kind: 'SAME_PAYMENT', settledAt: settlement.settledAt };
    }
    return {
      kind: 'OTHER_PAYMENT',
      paymentId: settlement.paymentId,
      settledAt: settlement.settledAt,
    };
  }

  async #recordAttempt(
    payment: PaymentRecord,
    signature: string,
    result: VerificationResult,
    checkedAt: string,
  ): Promise<PaymentRecord> {
    await this.#store.recordAttempt({
      paymentId: payment.id,
      signature,
      code: result.code,
      safeToFulfill: false,
      createdAt: checkedAt,
    });
    return this.#store.updateTracking(payment.id, {
      lastCheckedAt: checkedAt,
      lastOutcome: result.code,
    });
  }

  async #requirePayment(paymentId: string): Promise<PaymentRecord> {
    const payment = await this.#store.getPayment(paymentId);
    if (payment === null) throw new PaymentNotFoundError(paymentId);
    return payment;
  }

  async #reconcileTargets(options: ReconcileOptions, limit: number): Promise<PaymentRecord[]> {
    if (options.paymentIds !== undefined) {
      const found: PaymentRecord[] = [];
      for (const id of options.paymentIds) {
        const payment = await this.#store.getPayment(id);
        if (payment === null) throw new PaymentNotFoundError(id);
        found.push(payment);
      }
      return found;
    }
    return this.#store.listPayments({ status: 'PENDING', limit });
  }

  async #candidateSignatures(
    payment: PaymentRecord,
    discover: boolean,
    maxCandidates: number,
    clockSkewSeconds: number,
  ): Promise<string[]> {
    const candidates: string[] = [];
    if (payment.candidateSignature !== null) candidates.push(payment.candidateSignature);

    if (discover) {
      const getSignatures = this.#source.getSignaturesForAddress;
      if (getSignatures !== undefined) {
        const notBefore = Math.floor(Date.parse(payment.createdAt) / 1000) - clockSkewSeconds;
        for (const target of await candidateDiscoveryAddresses(payment)) {
          if (candidates.length >= maxCandidates) break;
          const refs: readonly SignatureRef[] = await getSignatures.call(this.#source, target, {
            limit: maxCandidates,
          });
          for (const ref of refs) {
            // A transaction that landed before the order existed cannot be its
            // payment. Signatures with no block time are kept rather than
            // guessed about.
            if (ref.blockTime !== null && Number(ref.blockTime) < notBefore) continue;
            if (ref.err !== null && ref.err !== undefined) continue;
            if (!candidates.includes(ref.signature)) candidates.push(ref.signature);
          }
        }
      }
    }
    return candidates.slice(0, maxCandidates);
  }
}

function settlementOutcomeFromStore(kind: SettleOutcome['kind']): SettlementOutcome {
  switch (kind) {
    case 'APPLIED':
      return 'APPLIED';
    case 'ALREADY_SETTLED':
      return 'ALREADY_SETTLED';
    case 'ALREADY_SETTLED_OTHER_SIGNATURE':
      return 'ALREADY_SETTLED_OTHER_SIGNATURE';
    case 'SIGNATURE_ALREADY_USED':
      return 'SIGNATURE_ALREADY_USED';
    case 'PAYMENT_NOT_PENDING':
      return 'PAYMENT_NOT_PENDING';
  }
}

function storeOutcomeCode(kind: SettleOutcome['kind']): VerificationCode {
  return kind === 'PAYMENT_NOT_PENDING' ? 'PAYMENT_NOT_PENDING' : 'DUPLICATE';
}

function storeOutcomeMessage(
  outcome: SettleOutcome,
  paymentId: string,
  signature: string,
): string {
  switch (outcome.kind) {
    case 'APPLIED':
      return 'Settlement applied.';
    case 'ALREADY_SETTLED':
      return `Payment "${paymentId}" was already settled by signature ${signature}. Fulfillment must not run again.`;
    case 'ALREADY_SETTLED_OTHER_SIGNATURE':
      return `Payment "${paymentId}" was already settled by a different signature (${outcome.payment.signature ?? 'unknown'}).`;
    case 'SIGNATURE_ALREADY_USED':
      return `Signature ${signature} already settled payment "${outcome.usedByPaymentId}" at ${outcome.usedAt}. One transaction cannot pay for two orders.`;
    case 'PAYMENT_NOT_PENDING':
      return `Payment "${paymentId}" is ${outcome.payment.status} and can no longer be settled.`;
  }
}

function settlementStateForOutcome(
  outcome: SettlementOutcome,
  verificationState: SettlementState,
): SettlementState {
  switch (outcome) {
    case 'APPLIED':
    case 'ALREADY_SETTLED':
    case 'ALREADY_SETTLED_OTHER_SIGNATURE':
      return 'SETTLED';
    case 'SIGNATURE_ALREADY_USED':
    case 'PAYMENT_NOT_PENDING':
      return 'REJECTED';
    case 'NOT_APPLIED':
      return verificationState;
  }
}

function assertAddress(value: string, label: string): void {
  if (!isAddress(value)) {
    throw new InvalidInputError(
      `${label} "${value}" is not a valid Solana address (base58-encoded 32-byte public key).`,
    );
  }
}

export function assertSignature(value: string): void {
  if (!isSignature(value)) {
    throw new InvalidInputError(
      `"${value}" is not a valid Solana transaction signature (base58-encoded 64 bytes).`,
    );
  }
}

function normalizeTimestamp(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidInputError(`Invalid timestamp: ${String(value)}`);
  }
  return date.toISOString();
}
