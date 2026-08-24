import Database from 'better-sqlite3';
import type { Database as SqliteDatabase, Statement, Transaction } from 'better-sqlite3';

import { DuplicatePaymentIdError, PaymentNotFoundError } from '../errors.js';
import type {
  AttemptRecord,
  CommitmentLevel,
  PaymentRecord,
  PaymentStatus,
  SettlementEvent,
  VerificationCode,
} from '../types.js';
import type {
  ListPaymentsFilter,
  PaymentStore,
  SettleInput,
  SettleOutcome,
  SettlementRecord,
  TrackingUpdate,
} from './types.js';

/**
 * Durable SQLite-backed store.
 *
 * Design notes:
 *
 *  - Amounts are stored as TEXT holding a decimal integer. SQLite INTEGER is
 *    signed 64-bit and JavaScript would read it back as a lossy double, so token
 *    base units are never stored as numbers.
 *  - `settlements.signature` is the primary key. That single constraint is what
 *    makes a Solana signature usable exactly once across the whole store, even
 *    across processes and restarts.
 *  - `settlements.payment_id` is UNIQUE, so a payment can settle at most once.
 *  - WAL plus `BEGIN IMMEDIATE` serializes concurrent settlement attempts from
 *    multiple processes sharing the same database file.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payments (
  id                  TEXT PRIMARY KEY,
  recipient           TEXT NOT NULL,
  mint                TEXT NOT NULL,
  amount              TEXT NOT NULL,
  required_commitment TEXT NOT NULL,
  reference           TEXT,
  status              TEXT NOT NULL,
  signature           TEXT,
  candidate_signature TEXT,
  created_at          TEXT NOT NULL,
  expires_at          TEXT,
  settled_at          TEXT,
  last_checked_at     TEXT,
  last_outcome        TEXT,
  metadata            TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_reference ON payments(reference);

CREATE TABLE IF NOT EXISTS settlements (
  signature   TEXT PRIMARY KEY,
  payment_id  TEXT NOT NULL UNIQUE REFERENCES payments(id),
  amount      TEXT NOT NULL,
  mint        TEXT NOT NULL,
  recipient   TEXT NOT NULL,
  slot        TEXT NOT NULL,
  settled_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id      TEXT NOT NULL REFERENCES payments(id),
  type            TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  signature       TEXT NOT NULL,
  amount          TEXT NOT NULL,
  mint            TEXT NOT NULL,
  recipient       TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  delivered_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_undelivered ON events(delivered_at);

CREATE TABLE IF NOT EXISTS attempts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id      TEXT NOT NULL REFERENCES payments(id),
  signature       TEXT NOT NULL,
  code            TEXT NOT NULL,
  safe_to_fulfill INTEGER NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_payment ON attempts(payment_id);
`;

interface PaymentRow {
  id: string;
  recipient: string;
  mint: string;
  amount: string;
  required_commitment: string;
  reference: string | null;
  status: string;
  signature: string | null;
  candidate_signature: string | null;
  created_at: string;
  expires_at: string | null;
  settled_at: string | null;
  last_checked_at: string | null;
  last_outcome: string | null;
  metadata: string;
}

interface SettlementRow {
  signature: string;
  payment_id: string;
  amount: string;
  mint: string;
  recipient: string;
  slot: string;
  settled_at: string;
}

interface EventRow {
  id: number;
  payment_id: string;
  type: string;
  idempotency_key: string;
  signature: string;
  amount: string;
  mint: string;
  recipient: string;
  created_at: string;
  delivered_at: string | null;
}

interface AttemptRow {
  id: number;
  payment_id: string;
  signature: string;
  code: string;
  safe_to_fulfill: number;
  created_at: string;
}

function toPaymentRecord(row: PaymentRow): PaymentRecord {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    recipient: row.recipient,
    mint: row.mint,
    amount: BigInt(row.amount),
    requiredCommitment: row.required_commitment as CommitmentLevel,
    reference: row.reference,
    status: row.status as PaymentStatus,
    signature: row.signature,
    candidateSignature: row.candidate_signature,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    settledAt: row.settled_at,
    lastCheckedAt: row.last_checked_at,
    lastOutcome: row.last_outcome as VerificationCode | null,
    metadata,
  };
}

function toSettlementRecord(row: SettlementRow): SettlementRecord {
  return {
    signature: row.signature,
    paymentId: row.payment_id,
    amount: BigInt(row.amount),
    mint: row.mint,
    recipient: row.recipient,
    slot: row.slot,
    settledAt: row.settled_at,
  };
}

function toEvent(row: EventRow): SettlementEvent {
  return {
    id: row.id,
    paymentId: row.payment_id,
    type: row.type as 'payment.settled',
    idempotencyKey: row.idempotency_key,
    signature: row.signature,
    amount: BigInt(row.amount),
    mint: row.mint,
    recipient: row.recipient,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

function toAttempt(row: AttemptRow): AttemptRecord {
  return {
    id: row.id,
    paymentId: row.payment_id,
    signature: row.signature,
    code: row.code as VerificationCode,
    safeToFulfill: row.safe_to_fulfill === 1,
    createdAt: row.created_at,
  };
}

export interface SqlitePaymentStoreOptions {
  /** File path, or `:memory:` for an ephemeral store. */
  readonly filename: string;
  readonly readonly?: boolean;
}

export class SqlitePaymentStore implements PaymentStore {
  readonly #db: SqliteDatabase;
  readonly #settleTxn: Transaction<(input: SettleInput) => SettleOutcome>;

  #selectPayment!: Statement<[string], PaymentRow>;
  #selectSettlement!: Statement<[string], SettlementRow>;

  constructor(options: SqlitePaymentStoreOptions | string) {
    const resolved: SqlitePaymentStoreOptions =
      typeof options === 'string' ? { filename: options } : options;

    this.#db = new Database(resolved.filename, { readonly: resolved.readonly ?? false });
    // WAL keeps readers from blocking the writer; busy_timeout makes concurrent
    // writers wait for the lock instead of failing immediately.
    if (resolved.filename !== ':memory:') this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('busy_timeout = 5000');
    this.#db.pragma('foreign_keys = ON');
    this.#db.exec(SCHEMA);

    this.#selectPayment = this.#db.prepare<[string], PaymentRow>(
      'SELECT * FROM payments WHERE id = ?',
    );
    this.#selectSettlement = this.#db.prepare<[string], SettlementRow>(
      'SELECT * FROM settlements WHERE signature = ?',
    );

    this.#settleTxn = this.#db.transaction((input: SettleInput): SettleOutcome => {
      const paymentRow = this.#selectPayment.get(input.paymentId);
      if (paymentRow === undefined) throw new PaymentNotFoundError(input.paymentId);

      const existing = this.#selectSettlement.get(input.signature);
      if (existing !== undefined) {
        if (existing.payment_id === input.paymentId) {
          return { kind: 'ALREADY_SETTLED', payment: toPaymentRecord(paymentRow) };
        }
        return {
          kind: 'SIGNATURE_ALREADY_USED',
          payment: toPaymentRecord(paymentRow),
          usedByPaymentId: existing.payment_id,
          usedAt: existing.settled_at,
        };
      }

      if (paymentRow.status === 'SETTLED') {
        return { kind: 'ALREADY_SETTLED_OTHER_SIGNATURE', payment: toPaymentRecord(paymentRow) };
      }
      if (paymentRow.status !== 'PENDING') {
        return { kind: 'PAYMENT_NOT_PENDING', payment: toPaymentRecord(paymentRow) };
      }

      // Compare-and-swap: only a row still in PENDING is updated.
      const updated = this.#db
        .prepare(
          `UPDATE payments
              SET status = 'SETTLED',
                  signature = ?,
                  settled_at = ?,
                  last_checked_at = ?,
                  last_outcome = 'VALID_PAYMENT'
            WHERE id = ? AND status = 'PENDING'`,
        )
        .run(input.signature, input.settledAt, input.settledAt, input.paymentId);

      if (updated.changes !== 1) {
        const current = this.#selectPayment.get(input.paymentId);
        if (current === undefined) throw new PaymentNotFoundError(input.paymentId);
        return { kind: 'PAYMENT_NOT_PENDING', payment: toPaymentRecord(current) };
      }

      this.#db
        .prepare(
          `INSERT INTO settlements (signature, payment_id, amount, mint, recipient, slot, settled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.signature,
          input.paymentId,
          input.amount.toString(),
          input.mint,
          input.recipient,
          input.slot,
          input.settledAt,
        );

      const eventInfo = this.#db
        .prepare(
          `INSERT INTO events (payment_id, type, idempotency_key, signature, amount, mint, recipient, created_at, delivered_at)
           VALUES (?, 'payment.settled', ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          input.paymentId,
          `payment.settled:${input.paymentId}`,
          input.signature,
          input.amount.toString(),
          input.mint,
          input.recipient,
          input.settledAt,
        );

      const settledRow = this.#selectPayment.get(input.paymentId);
      if (settledRow === undefined) throw new PaymentNotFoundError(input.paymentId);

      return {
        kind: 'APPLIED',
        payment: toPaymentRecord(settledRow),
        event: {
          id: Number(eventInfo.lastInsertRowid),
          paymentId: input.paymentId,
          type: 'payment.settled',
          idempotencyKey: `payment.settled:${input.paymentId}`,
          signature: input.signature,
          amount: input.amount,
          mint: input.mint,
          recipient: input.recipient,
          createdAt: input.settledAt,
          deliveredAt: null,
        },
      };
    });
  }

  async createPayment(record: PaymentRecord): Promise<PaymentRecord> {
    try {
      this.#db
        .prepare(
          `INSERT INTO payments (id, recipient, mint, amount, required_commitment, reference, status,
                                 signature, candidate_signature, created_at, expires_at, settled_at,
                                 last_checked_at, last_outcome, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.recipient,
          record.mint,
          record.amount.toString(),
          record.requiredCommitment,
          record.reference,
          record.status,
          record.signature,
          record.candidateSignature,
          record.createdAt,
          record.expiresAt,
          record.settledAt,
          record.lastCheckedAt,
          record.lastOutcome,
          JSON.stringify(record.metadata ?? {}),
        );
    } catch (error) {
      if (isUniqueViolation(error)) throw new DuplicatePaymentIdError(record.id);
      throw error;
    }
    return record;
  }

  async getPayment(paymentId: string): Promise<PaymentRecord | null> {
    const row = this.#selectPayment.get(paymentId);
    return row === undefined ? null : toPaymentRecord(row);
  }

  async listPayments(filter: ListPaymentsFilter = {}): Promise<PaymentRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.createdBefore !== undefined) {
      clauses.push('created_at <= ?');
      params.push(filter.createdBefore);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit !== undefined ? 'LIMIT ?' : '';
    if (filter.limit !== undefined) params.push(filter.limit);

    const rows = this.#db
      .prepare<unknown[], PaymentRow>(
        `SELECT * FROM payments ${where} ORDER BY created_at ASC, id ASC ${limit}`,
      )
      .all(...params);
    return rows.map(toPaymentRecord);
  }

  async updateTracking(paymentId: string, update: TrackingUpdate): Promise<PaymentRecord> {
    const result = this.#db
      .prepare(
        `UPDATE payments
            SET last_checked_at = ?,
                last_outcome = ?,
                candidate_signature = COALESCE(?, candidate_signature)
          WHERE id = ?`,
      )
      .run(update.lastCheckedAt, update.lastOutcome, update.candidateSignature ?? null, paymentId);
    if (result.changes !== 1) throw new PaymentNotFoundError(paymentId);
    return this.#requirePayment(paymentId);
  }

  async setCandidateSignature(paymentId: string, signature: string): Promise<PaymentRecord> {
    const result = this.#db
      .prepare('UPDATE payments SET candidate_signature = ? WHERE id = ?')
      .run(signature, paymentId);
    if (result.changes !== 1) throw new PaymentNotFoundError(paymentId);
    return this.#requirePayment(paymentId);
  }

  async markExpired(paymentId: string, at: string): Promise<PaymentRecord> {
    this.#db
      .prepare(
        `UPDATE payments SET status = 'EXPIRED', last_checked_at = ? WHERE id = ? AND status = 'PENDING'`,
      )
      .run(at, paymentId);
    return this.#requirePayment(paymentId);
  }

  async cancelPayment(paymentId: string, at: string): Promise<PaymentRecord> {
    this.#db
      .prepare(
        `UPDATE payments SET status = 'CANCELED', last_checked_at = ? WHERE id = ? AND status = 'PENDING'`,
      )
      .run(at, paymentId);
    return this.#requirePayment(paymentId);
  }

  async settle(input: SettleInput): Promise<SettleOutcome> {
    // `.immediate` acquires the write lock up front so two processes racing to
    // settle the same payment serialize instead of both reading PENDING.
    return this.#settleTxn.immediate(input);
  }

  async getSettlementBySignature(signature: string): Promise<SettlementRecord | null> {
    const row = this.#selectSettlement.get(signature);
    return row === undefined ? null : toSettlementRecord(row);
  }

  async recordAttempt(attempt: Omit<AttemptRecord, 'id'>): Promise<AttemptRecord> {
    const info = this.#db
      .prepare(
        `INSERT INTO attempts (payment_id, signature, code, safe_to_fulfill, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        attempt.paymentId,
        attempt.signature,
        attempt.code,
        attempt.safeToFulfill ? 1 : 0,
        attempt.createdAt,
      );
    return { ...attempt, id: Number(info.lastInsertRowid) };
  }

  async listAttempts(paymentId: string): Promise<AttemptRecord[]> {
    const rows = this.#db
      .prepare<[string], AttemptRow>(
        'SELECT * FROM attempts WHERE payment_id = ? ORDER BY id ASC',
      )
      .all(paymentId);
    return rows.map(toAttempt);
  }

  async listEvents(
    options: { undeliveredOnly?: boolean; limit?: number } = {},
  ): Promise<SettlementEvent[]> {
    const where = options.undeliveredOnly === true ? 'WHERE delivered_at IS NULL' : '';
    const params: unknown[] = [];
    const limit = options.limit !== undefined ? 'LIMIT ?' : '';
    if (options.limit !== undefined) params.push(options.limit);
    const rows = this.#db
      .prepare<unknown[], EventRow>(`SELECT * FROM events ${where} ORDER BY id ASC ${limit}`)
      .all(...params);
    return rows.map(toEvent);
  }

  async markEventDelivered(eventId: number, at: string): Promise<void> {
    this.#db.prepare('UPDATE events SET delivered_at = ? WHERE id = ?').run(at, eventId);
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  #requirePayment(paymentId: string): PaymentRecord {
    const row = this.#selectPayment.get(paymentId);
    if (row === undefined) throw new PaymentNotFoundError(paymentId);
    return toPaymentRecord(row);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT')
  );
}
