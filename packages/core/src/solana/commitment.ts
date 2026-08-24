import type { CommitmentLevel } from '../types.js';

/** Commitment levels ordered from weakest to strongest. */
export const COMMITMENT_RANK: Readonly<Record<CommitmentLevel, number>> = {
  processed: 1,
  confirmed: 2,
  finalized: 3,
};

export const COMMITMENT_LEVELS: readonly CommitmentLevel[] = ['processed', 'confirmed', 'finalized'];

export function isCommitmentLevel(value: unknown): value is CommitmentLevel {
  return typeof value === 'string' && value in COMMITMENT_RANK;
}

/** True when `observed` is at least as strong as `required`. */
export function satisfiesCommitment(
  observed: CommitmentLevel | null,
  required: CommitmentLevel,
): boolean {
  if (observed === null) return false;
  return COMMITMENT_RANK[observed] >= COMMITMENT_RANK[required];
}

/**
 * The weakest commitment at which a transaction's contents can be read back.
 *
 * `getTransaction` only serves `confirmed` and `finalized`. A transaction that
 * is merely `processed` cannot be fetched, so its recipient, mint and amount
 * cannot be checked at all.
 */
export const MINIMUM_VERIFIABLE_COMMITMENT: CommitmentLevel = 'confirmed';
