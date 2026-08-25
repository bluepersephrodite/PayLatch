import { DuplicatePaymentIdError, PaymentNotFoundError } from '../errors.js';
import type { AttemptRecord, PaymentRecord, SettlementEvent } from '../types.js';
import type {
  ListPaymentsFilter,
  PaymentStore,
  SettleInput,
  SettleOutcome,
  SettlementRecord,
  TrackingUpdate,
} from './types.js';

/**
 * In-memory store.
 *
 * Has no native dependency, so it runs anywhere the engine does — including a
 * browser. Use it for tests, for ephemeral verification where nothing needs to
 * outlive the process, and for client-side demos.
 *
 * It provides the same exactly-once guarantee as the SQLite store *within one
 * process*: `settle` performs its check-and-mutate synchronously, with no await
 * between reading state and writing it, so no interleaving is possible on
 * JavaScript's single-threaded event loop.
 *
 * It provides no durability. A restart forgets every settled signature, so a
 * replayed payment would settle a second time. Never use it as the system of
 * record for real fulfilment; use `@paylatch/core/sqlite` or another durable
 * implementation of {@link PaymentStore}.
 */
export class MemoryPaymentStore implements PaymentStore {
  readonly #payments = new Map<string, PaymentRecord>();
  readonly #settlements = new Map<string, SettlementRecord>();
  readonly #eventKeys = new Set<string>();
  readonly #events: SettlementEvent[] = [];
  readonly #attempts: AttemptRecord[] = [];
  #nextEventId = 1;
  #nextAttemptId = 1;

  async createPayment(record: PaymentRecord): Promise<PaymentRecord> {
    if (this.#payments.has(record.id)) throw new DuplicatePaymentIdError(record.id);
    this.#payments.set(record.id, record);
    return record;
  }

  async getPayment(paymentId: string): Promise<PaymentRecord | null> {
    return this.#payments.get(paymentId) ?? null;
  }

  async listPayments(filter: ListPaymentsFilter = {}): Promise<PaymentRecord[]> {
    let records = [...this.#payments.values()];
    if (filter.status !== undefined) {
      records = records.filter((record) => record.status === filter.status);
    }
    if (filter.createdBefore !== undefined) {
      const cutoff = filter.createdBefore;
      records = records.filter((record) => record.createdAt <= cutoff);
    }
    records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return filter.limit === undefined ? records : records.slice(0, filter.limit);
  }

  async updateTracking(paymentId: string, update: TrackingUpdate): Promise<PaymentRecord> {
    const payment = this.#require(paymentId);
    const next: PaymentRecord = {
      ...payment,
      lastCheckedAt: update.lastCheckedAt,
      lastOutcome: update.lastOutcome,
      candidateSignature: update.candidateSignature ?? payment.candidateSignature,
    };
    this.#payments.set(paymentId, next);
    return next;
  }

  async setCandidateSignature(paymentId: string, signature: string): Promise<PaymentRecord> {
    const payment = this.#require(paymentId);
    const next: PaymentRecord = { ...payment, candidateSignature: signature };
    this.#payments.set(paymentId, next);
    return next;
  }

  async markExpired(paymentId: string, at: string): Promise<PaymentRecord> {
    return this.#transitionIfPending(paymentId, 'EXPIRED', at);
  }

  async cancelPayment(paymentId: string, at: string): Promise<PaymentRecord> {
    return this.#transitionIfPending(paymentId, 'CANCELED', at);
  }

  /**
   * Atomic within this process: every read and write below happens in one
   * synchronous run-to-completion block.
   */
  async settle(input: SettleInput): Promise<SettleOutcome> {
    const payment = this.#require(input.paymentId);

    const existing = this.#settlements.get(input.signature);
    if (existing !== undefined) {
      if (existing.paymentId === input.paymentId) {
        return { kind: 'ALREADY_SETTLED', payment };
      }
      return {
        kind: 'SIGNATURE_ALREADY_USED',
        payment,
        usedByPaymentId: existing.paymentId,
        usedAt: existing.settledAt,
      };
    }

    if (payment.status === 'SETTLED') {
      return { kind: 'ALREADY_SETTLED_OTHER_SIGNATURE', payment };
    }
    if (payment.status !== 'PENDING') {
      return { kind: 'PAYMENT_NOT_PENDING', payment };
    }

    const idempotencyKey = `payment.settled:${input.paymentId}`;
    if (this.#eventKeys.has(idempotencyKey)) {
      // Defensive: a settled payment must already have been caught above.
      return { kind: 'ALREADY_SETTLED_OTHER_SIGNATURE', payment };
    }

    const settled: PaymentRecord = {
      ...payment,
      status: 'SETTLED',
      signature: input.signature,
      settledAt: input.settledAt,
      lastCheckedAt: input.settledAt,
      lastOutcome: 'VALID_PAYMENT',
    };
    this.#payments.set(input.paymentId, settled);
    this.#settlements.set(input.signature, {
      signature: input.signature,
      paymentId: input.paymentId,
      amount: input.amount,
      mint: input.mint,
      recipient: input.recipient,
      slot: input.slot,
      settledAt: input.settledAt,
    });

    const event: SettlementEvent = {
      id: this.#nextEventId++,
      paymentId: input.paymentId,
      type: 'payment.settled',
      idempotencyKey,
      signature: input.signature,
      amount: input.amount,
      mint: input.mint,
      recipient: input.recipient,
      createdAt: input.settledAt,
      deliveredAt: null,
    };
    this.#eventKeys.add(idempotencyKey);
    this.#events.push(event);

    return { kind: 'APPLIED', payment: settled, event };
  }

  async getSettlementBySignature(signature: string): Promise<SettlementRecord | null> {
    return this.#settlements.get(signature) ?? null;
  }

  async recordAttempt(attempt: Omit<AttemptRecord, 'id'>): Promise<AttemptRecord> {
    const record: AttemptRecord = { ...attempt, id: this.#nextAttemptId++ };
    this.#attempts.push(record);
    return record;
  }

  async listAttempts(paymentId: string): Promise<AttemptRecord[]> {
    return this.#attempts.filter((attempt) => attempt.paymentId === paymentId);
  }

  async listEvents(
    options: { undeliveredOnly?: boolean; limit?: number } = {},
  ): Promise<SettlementEvent[]> {
    let events = [...this.#events];
    if (options.undeliveredOnly === true) {
      events = events.filter((event) => event.deliveredAt === null);
    }
    return options.limit === undefined ? events : events.slice(0, options.limit);
  }

  async markEventDelivered(eventId: number, at: string): Promise<void> {
    const index = this.#events.findIndex((event) => event.id === eventId);
    if (index >= 0) this.#events[index] = { ...this.#events[index]!, deliveredAt: at };
  }

  async close(): Promise<void> {
    // Nothing to release.
  }

  #require(paymentId: string): PaymentRecord {
    const payment = this.#payments.get(paymentId);
    if (payment === undefined) throw new PaymentNotFoundError(paymentId);
    return payment;
  }

  #transitionIfPending(
    paymentId: string,
    status: 'EXPIRED' | 'CANCELED',
    at: string,
  ): PaymentRecord {
    const payment = this.#require(paymentId);
    if (payment.status !== 'PENDING') return payment;
    const next: PaymentRecord = { ...payment, status, lastCheckedAt: at };
    this.#payments.set(paymentId, next);
    return next;
  }
}
