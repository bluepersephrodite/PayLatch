import { NATIVE_SOL_MINT, SOL_DECIMALS, SYSTEM_PROGRAM_ADDRESS } from '../constants.js';
import type { ObservedCredit } from '../types.js';
import type { RawTokenBalance, RawTransaction } from './types.js';

/**
 * Credit extraction.
 *
 * PayLatch measures what a recipient actually received by differencing the
 * balances the validator recorded before and after execution, rather than by
 * reading transfer instructions.
 *
 * Instruction parsing is not sufficient:
 *
 *  - the unchecked SPL `transfer` instruction does not carry the mint, so the
 *    mint has to be resolved out of band and can be spoofed by an attacker who
 *    controls the token account they name;
 *  - a transfer can happen inside a CPI, so it appears only in inner
 *    instructions of an arbitrary program;
 *  - a failed transaction still contains perfectly well-formed transfer
 *    instructions that moved nothing;
 *  - multiple transfers, fees taken by the token program, and transfer hooks
 *    all change the amount that actually lands.
 *
 * Balance deltas are the validator's own record of net effect and are immune to
 * all of the above.
 */

interface BalanceSide {
  readonly amount: bigint;
  readonly mint: string;
  readonly owner: string | null;
  readonly programId: string | null;
  readonly decimals: number;
}

function indexTokenBalances(
  balances: readonly RawTokenBalance[] | null | undefined,
): Map<number, BalanceSide> {
  const map = new Map<number, BalanceSide>();
  for (const entry of balances ?? []) {
    map.set(entry.accountIndex, {
      amount: BigInt(entry.uiTokenAmount.amount),
      mint: entry.mint,
      owner: entry.owner ?? null,
      programId: entry.programId ?? null,
      decimals: entry.uiTokenAmount.decimals,
    });
  }
  return map;
}

/**
 * Net positive SPL token balance changes in a transaction.
 *
 * An account present only in `postTokenBalances` was created by this
 * transaction, so its prior balance is zero.
 */
export function extractTokenCredits(tx: RawTransaction): ObservedCredit[] {
  const pre = indexTokenBalances(tx.meta.preTokenBalances);
  const post = indexTokenBalances(tx.meta.postTokenBalances);

  const credits: ObservedCredit[] = [];
  for (const [accountIndex, after] of post) {
    const before = pre.get(accountIndex);
    // Only diff against a prior balance of the same mint. A token account can
    // in principle be closed and re-created for a different mint within one
    // transaction, and subtracting across that change would misreport the
    // credit. An unmatched mint is treated as a prior balance of zero.
    const priorAmount = before !== undefined && before.mint === after.mint ? before.amount : 0n;
    const delta = after.amount - priorAmount;
    if (delta <= 0n) continue;

    const account = tx.accountKeys[accountIndex];
    if (account === undefined) {
      // The account index does not resolve against the key list. Rather than
      // guess, skip it: an unattributable credit must never satisfy a payment.
      continue;
    }
    credits.push({
      mint: after.mint,
      account,
      owner: after.owner ?? (before?.mint === after.mint ? before.owner : null) ?? null,
      amount: delta,
      decimals: after.decimals,
      programId: after.programId ?? (before?.mint === after.mint ? before.programId : null) ?? '',
      matchedBy: 'owner',
    });
  }
  return credits;
}

/**
 * Net positive native SOL balance changes, in lamports.
 *
 * The fee payer's raw delta is reduced by the transaction fee it paid. That fee
 * is not a payment-relevant debit, so it is added back to measure the amount
 * actually received.
 */
export function extractNativeCredits(tx: RawTransaction): ObservedCredit[] {
  const { preBalances, postBalances, fee } = tx.meta;
  const feeLamports = BigInt(fee);
  const credits: ObservedCredit[] = [];

  const length = Math.min(preBalances.length, postBalances.length, tx.accountKeys.length);
  for (let index = 0; index < length; index += 1) {
    const before = preBalances[index];
    const after = postBalances[index];
    const account = tx.accountKeys[index];
    if (before === undefined || after === undefined || account === undefined) continue;

    // Account index 0 is always the fee payer.
    const feeAdjustment = index === 0 ? feeLamports : 0n;
    const delta = BigInt(after) - BigInt(before) + feeAdjustment;
    if (delta <= 0n) continue;

    credits.push({
      mint: NATIVE_SOL_MINT,
      account,
      owner: account,
      amount: delta,
      decimals: SOL_DECIMALS,
      programId: SYSTEM_PROGRAM_ADDRESS,
      matchedBy: 'native',
    });
  }
  return credits;
}

/** All net credits in a transaction, SPL tokens and native SOL together. */
export function extractCredits(tx: RawTransaction): ObservedCredit[] {
  return [...extractTokenCredits(tx), ...extractNativeCredits(tx)];
}

/**
 * Select the credits that belong to an expected recipient.
 *
 * A recipient is matched either as the owner of a token account or as an
 * explicit token account address, so callers may register either a wallet
 * address or a specific token account. `matchedBy` records which applied.
 */
export function selectRecipientCredits(
  credits: readonly ObservedCredit[],
  recipient: string,
): ObservedCredit[] {
  const selected: ObservedCredit[] = [];
  for (const credit of credits) {
    if (credit.matchedBy === 'native') {
      if (credit.account === recipient) selected.push(credit);
      continue;
    }
    if (credit.owner === recipient) {
      selected.push({ ...credit, matchedBy: 'owner' });
    } else if (credit.account === recipient) {
      selected.push({ ...credit, matchedBy: 'tokenAccount' });
    }
  }
  return selected;
}

/** Sum the credits whose mint equals `mint`. */
export function sumCreditsForMint(credits: readonly ObservedCredit[], mint: string): bigint {
  let total = 0n;
  for (const credit of credits) {
    if (credit.mint === mint) total += credit.amount;
  }
  return total;
}
