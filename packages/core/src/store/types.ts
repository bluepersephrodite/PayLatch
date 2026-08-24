import type {
  AttemptRecord,
  PaymentRecord,
  PaymentStatus,
  SettlementEvent,
  VerificationCode,
} from '../types.js';

/** A durable record that one signature settled one payment. */
export interface SettlementRecord {
  readonly signature: string;
  readonly paymentId: string;
  readonly amount: bigint;
  readonly mint: string;
  readonly recipient: string;
  readonly slot: string;
  readonly settledAt: string;
}

export interface SettleInput {
  readonly paymentId: string;
  readonly signature: string;
  readonly amount: bigint;
  readonly mint: string;
  readonly recipient: string;
  readonly slot: string;
  readonly settledAt: string;
}

/**
 * The outcome of an atomic settlement attempt.
 *
 * Exactly one attempt per payment can ever return `APPLIED`. Every other
 * attempt, in this process or any other, at any later time, returns one of the
 * remaining variants.
 */
export type SettleOutcome =
  | { readonly kind: 'APPLIED'; readonly payment: PaymentRecord; readonly event: SettlementEvent }
  | { readonly kind: 'ALREADY_SETTLED'; readonly payment: PaymentRecord }
  | { readonly kind: 'ALREADY_SETTLED_OTHER_SIGNATURE'; readonly payment: PaymentRecord }
  | {
      readonly kind: 'SIGNATURE_ALREADY_USED';
      readonly payment: PaymentRecord;
      readonly usedByPaymentId: string;
      readonly usedAt: string;
    }
  | { readonly kind: 'PAYMENT_NOT_PENDING'; readonly payment: PaymentRecord };

export interface ListPaymentsFilter {
  readonly status?: PaymentStatus;
  readonly limit?: number;
  /** Only payments created at or before this ISO timestamp. */
  readonly createdBefore?: string;
}

export interface TrackingUpdate {
  readonly lastCheckedAt: string;
  readonly lastOutcome: VerificationCode;
  readonly candidateSignature?: string;
}

/**
 * Durable state for PayLatch.
 *
 * The critical contract is {@link PaymentStore.settle}: it must apply the
 * PENDING -> SETTLED transition, the signature reservation and the settlement
 * event as one atomic, serializable unit. Everything else in PayLatch depends
 * on that guarantee for exactly-once fulfillment.
 */
export interface PaymentStore {
  createPayment(record: PaymentRecord): Promise<PaymentRecord>;
  getPayment(paymentId: string): Promise<PaymentRecord | null>;
  listPayments(filter?: ListPaymentsFilter): Promise<PaymentRecord[]>;
  updateTracking(paymentId: string, update: TrackingUpdate): Promise<PaymentRecord>;
  setCandidateSignature(paymentId: string, signature: string): Promise<PaymentRecord>;
  markExpired(paymentId: string, at: string): Promise<PaymentRecord>;
  cancelPayment(paymentId: string, at: string): Promise<PaymentRecord>;

  /** Atomic, exactly-once settlement. See {@link SettleOutcome}. */
  settle(input: SettleInput): Promise<SettleOutcome>;
  getSettlementBySignature(signature: string): Promise<SettlementRecord | null>;

  recordAttempt(
    attempt: Omit<AttemptRecord, 'id'>,
  ): Promise<AttemptRecord>;
  listAttempts(paymentId: string): Promise<AttemptRecord[]>;

  listEvents(options?: { readonly undeliveredOnly?: boolean; readonly limit?: number }): Promise<
    SettlementEvent[]
  >;
  markEventDelivered(eventId: number, at: string): Promise<void>;

  close(): Promise<void>;
}
