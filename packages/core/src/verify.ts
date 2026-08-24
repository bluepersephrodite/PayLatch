import { formatBaseUnits } from './amount.js';
import { isNativeSolMint } from './constants.js';
import { toJson } from './json.js';
import { satisfiesCommitment } from './solana/commitment.js';
import { extractCredits, selectRecipientCredits, sumCreditsForMint } from './solana/credits.js';
import type { TransactionLookup } from './solana/types.js';
import type {
  Check,
  ObservedCredit,
  ObservedTransaction,
  PaymentChecks,
  PaymentRecord,
  SettlementState,
  VerificationCode,
  VerificationResult,
} from './types.js';

/** Whether a signature has already been consumed by a settlement. */
export type DuplicateState =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'SAME_PAYMENT'; readonly settledAt: string }
  | { readonly kind: 'OTHER_PAYMENT'; readonly paymentId: string; readonly settledAt: string };

export interface VerifyTransactionInput {
  readonly expected: PaymentRecord;
  readonly signature: string;
  readonly lookup: TransactionLookup;
  readonly duplicate: DuplicateState;
  readonly now?: Date;
}

const PASS = (detail: string): Check => ({ status: 'PASS', detail });
const FAIL = (detail: string): Check => ({ status: 'FAIL', detail });
const UNKNOWN = (detail: string): Check => ({ status: 'UNKNOWN', detail });
const SKIPPED = (detail: string): Check => ({ status: 'SKIPPED', detail });

/**
 * Precedence used to collapse the check matrix into one code.
 *
 * The order is fixed so that identical inputs always produce an identical code.
 * Definite facts about the transaction rank above liveness concerns: a
 * transaction with the wrong amount is reported as WRONG_AMOUNT even if it is
 * also not yet finalized, because more confirmations will never fix the amount.
 */
export const CODE_PRECEDENCE: readonly VerificationCode[] = [
  'PAYMENT_NOT_PENDING',
  'NOT_FOUND',
  'TRANSACTION_FAILED',
  'WRONG_RECIPIENT',
  'WRONG_MINT',
  'WRONG_AMOUNT',
  'REFERENCE_MISMATCH',
  'NOT_CONFIRMED',
  'DUPLICATE',
  'VALID_PAYMENT',
];

const SETTLEMENT_STATE_BY_CODE: Readonly<Record<VerificationCode, SettlementState>> = {
  VALID_PAYMENT: 'SETTLED',
  // Retryable: the transaction may still land or gain confirmations.
  NOT_FOUND: 'PENDING',
  NOT_CONFIRMED: 'PENDING',
  // Terminal for this signature. A different transaction may still pay the order.
  WRONG_RECIPIENT: 'REJECTED',
  WRONG_MINT: 'REJECTED',
  WRONG_AMOUNT: 'REJECTED',
  TRANSACTION_FAILED: 'REJECTED',
  REFERENCE_MISMATCH: 'REJECTED',
  DUPLICATE: 'REJECTED',
  PAYMENT_NOT_PENDING: 'REJECTED',
};

export function settlementStateForCode(code: VerificationCode): SettlementState {
  return SETTLEMENT_STATE_BY_CODE[code];
}

function describeMint(mint: string): string {
  return isNativeSolMint(mint) ? `native SOL (${mint})` : mint;
}

function describeCredit(credit: ObservedCredit): string {
  const amount = `${credit.amount.toString()} base units (${formatBaseUnits(credit.amount, credit.decimals)})`;
  return `${amount} of ${describeMint(credit.mint)} into ${credit.account}`;
}

/**
 * Verify one signature against one expected payment.
 *
 * Pure: it performs no I/O and mutates nothing. All ledger data arrives in
 * `lookup` and all duplicate state arrives in `duplicate`, which makes the
 * settlement rules exhaustively testable against captured real transactions.
 */
export function verifyTransaction(input: VerifyTransactionInput): VerificationResult {
  const { expected, signature, lookup, duplicate } = input;
  const now = input.now ?? new Date();
  const tx = lookup.transaction;
  const status = lookup.status;

  const found = tx !== null || status !== null;
  const rawErr = tx?.meta.err ?? status?.err ?? null;
  const failed = found && rawErr !== null && rawErr !== undefined;

  // --- transaction presence -------------------------------------------------
  const transactionFound: Check = found
    ? PASS(
        tx !== null
          ? `Transaction ${signature} found in slot ${tx.slot}.`
          : `Signature ${signature} is known to the RPC node but its transaction is not retrievable yet.`,
      )
    : FAIL(
        `No transaction with signature ${signature} is known to the RPC node. ` +
          'It may never have been submitted, may have been dropped before execution, ' +
          'or may be older than the history this node retains.',
      );

  // --- execution result -----------------------------------------------------
  let transactionSucceeded: Check;
  if (!found) {
    transactionSucceeded = UNKNOWN('No transaction to inspect.');
  } else if (failed) {
    transactionSucceeded = FAIL(
      `Transaction executed but failed on chain with error ${toJson(rawErr)}. ` +
        'A failed transaction still appears on the ledger and still contains its ' +
        'transfer instructions, but it moved no funds.',
    );
  } else if (tx === null) {
    transactionSucceeded = UNKNOWN(
      'Transaction is not yet available at confirmed commitment, so its result cannot be read.',
    );
  } else {
    transactionSucceeded = PASS('Transaction executed successfully (meta.err is null).');
  }

  // --- what the recipient actually received --------------------------------
  const contentUnverifiable = tx === null || failed;
  let recipientCredits: ObservedCredit[] = [];
  let matchedMintCredits: ObservedCredit[] = [];
  let observedAmount = 0n;

  let recipient: Check;
  let mint: Check;
  let amount: Check;

  if (contentUnverifiable) {
    const reason =
      tx === null
        ? 'transaction contents are not available at confirmed commitment yet'
        : 'the transaction failed, so all balance changes were rolled back';
    recipient = UNKNOWN(`Cannot verify recipient: ${reason}.`);
    mint = UNKNOWN(`Cannot verify mint: ${reason}.`);
    amount = UNKNOWN(`Cannot verify amount: ${reason}.`);
  } else {
    recipientCredits = selectRecipientCredits(extractCredits(tx), expected.recipient);
    matchedMintCredits = recipientCredits.filter((credit) => credit.mint === expected.mint);
    observedAmount = sumCreditsForMint(recipientCredits, expected.mint);

    if (recipientCredits.length === 0) {
      recipient = FAIL(
        `${expected.recipient} received no net credit in this transaction. ` +
          'Balances were compared before and after execution and no increase was attributed to it.',
      );
    } else {
      const via = recipientCredits.map((credit) => credit.matchedBy);
      recipient = PASS(
        `${expected.recipient} was credited by this transaction ` +
          `(matched as ${[...new Set(via)].join(' and ')}): ` +
          `${recipientCredits.map(describeCredit).join('; ')}.`,
      );
    }

    if (recipient.status !== 'PASS') {
      mint = UNKNOWN('Cannot verify mint: the expected recipient was not credited.');
      amount = UNKNOWN('Cannot verify amount: the expected recipient was not credited.');
    } else if (matchedMintCredits.length === 0) {
      const seen = [...new Set(recipientCredits.map((credit) => credit.mint))];
      mint = FAIL(
        `Recipient was credited, but not in the expected mint ${describeMint(expected.mint)}. ` +
          `Mints actually credited: ${seen.map(describeMint).join(', ')}.`,
      );
      amount = UNKNOWN('Cannot verify amount: the expected mint was not credited.');
    } else {
      mint = PASS(`Recipient was credited in the expected mint ${describeMint(expected.mint)}.`);
      const decimals = matchedMintCredits[0]?.decimals ?? 0;
      if (observedAmount === expected.amount) {
        amount = PASS(
          `Received exactly ${observedAmount.toString()} base units ` +
            `(${formatBaseUnits(observedAmount, decimals)}).`,
        );
      } else {
        const direction = observedAmount > expected.amount ? 'more' : 'less';
        amount = FAIL(
          `Expected ${expected.amount.toString()} base units ` +
            `(${formatBaseUnits(expected.amount, decimals)}) but the recipient received ` +
            `${observedAmount.toString()} (${formatBaseUnits(observedAmount, decimals)}), ` +
            `which is ${direction}. Amounts must match exactly.`,
        );
      }
    }
  }

  // --- reference key --------------------------------------------------------
  let reference: Check;
  if (expected.reference === null) {
    reference = SKIPPED('No reference key was registered for this payment.');
  } else if (tx === null) {
    reference = UNKNOWN('Cannot verify reference: transaction contents are not available yet.');
  } else if (tx.accountKeys.includes(expected.reference)) {
    reference = PASS(`Reference key ${expected.reference} is present in the transaction.`);
  } else {
    reference = FAIL(
      `Reference key ${expected.reference} is not among the accounts of this transaction. ` +
        'The transaction does not belong to this order.',
    );
  }

  // --- finality -------------------------------------------------------------
  let finality: Check;
  if (status === null) {
    finality = UNKNOWN('No confirmation status is available for this signature.');
  } else if (satisfiesCommitment(status.confirmationStatus, expected.requiredCommitment)) {
    finality = PASS(
      `Commitment is "${status.confirmationStatus}", which satisfies the required ` +
        `"${expected.requiredCommitment}"` +
        (status.confirmations === null
          ? ' (rooted).'
          : ` (${status.confirmations} confirmations).`),
    );
  } else {
    finality = FAIL(
      `Commitment is "${status.confirmationStatus ?? 'unknown'}", which does not yet satisfy the ` +
        `required "${expected.requiredCommitment}". A transaction below the required commitment ` +
        'can still be dropped or rolled back.',
    );
  }

  // --- idempotency ----------------------------------------------------------
  let duplicateCheck: Check;
  switch (duplicate.kind) {
    case 'SAME_PAYMENT':
      duplicateCheck = FAIL(
        `This signature already settled payment "${expected.id}" at ${duplicate.settledAt}. ` +
          'It cannot settle again.',
      );
      break;
    case 'OTHER_PAYMENT':
      duplicateCheck = FAIL(
        `This signature already settled a different payment ("${duplicate.paymentId}") at ` +
          `${duplicate.settledAt}. One transaction cannot pay for two orders.`,
      );
      break;
    case 'NONE':
      // The signature itself is unused, but the order may already be paid by a
      // different transaction. A settled payment must never look fulfillable
      // again, whichever signature is presented.
      duplicateCheck =
        expected.status === 'SETTLED'
          ? FAIL(
              `Payment "${expected.id}" was already settled by signature ` +
                `${expected.signature ?? 'unknown'}` +
                (expected.settledAt === null ? '' : ` at ${expected.settledAt}`) +
                '. A payment settles at most once.',
            )
          : PASS('This signature has not settled any payment before.');
      break;
  }

  const checks: PaymentChecks = {
    transactionFound,
    transactionSucceeded,
    recipient,
    mint,
    amount,
    reference,
    finality,
    duplicate: duplicateCheck,
  };

  const code = selectCode(expected, checks, tx === null);
  const observed: ObservedTransaction | null =
    tx === null && status === null
      ? null
      : {
          signature,
          slot: BigInt(tx?.slot ?? status?.slot ?? '0'),
          blockTime: tx?.blockTime != null ? Number(tx.blockTime) : null,
          success: found && !failed && tx !== null,
          err: rawErr,
          fee: BigInt(tx?.meta.fee ?? '0'),
          confirmationStatus: status?.confirmationStatus ?? null,
          confirmations: status?.confirmations ?? null,
          recipientCredits,
          matchedMintCredits,
          observedAmount,
          accountKeys: tx?.accountKeys ?? [],
        };

  return {
    paymentId: expected.id,
    signature,
    code,
    safeToFulfill: code === 'VALID_PAYMENT',
    settlementState: settlementStateForCode(code),
    message: messageForCode(code, checks),
    checks,
    observed,
    expected: {
      paymentId: expected.id,
      recipient: expected.recipient,
      mint: expected.mint,
      amount: expected.amount,
      requiredCommitment: expected.requiredCommitment,
      reference: expected.reference,
    },
    checkedAt: now.toISOString(),
  };
}

/**
 * Collapse the check matrix into a single code.
 *
 * VALID_PAYMENT requires every check to be PASS or SKIPPED. An UNKNOWN check is
 * never treated as success: if the ledger has not told us something, PayLatch
 * reports the payment as not yet confirmed rather than assuming the best.
 */
function selectCode(
  expected: PaymentRecord,
  checks: PaymentChecks,
  transactionUnavailable: boolean,
): VerificationCode {
  if (expected.status === 'EXPIRED' || expected.status === 'CANCELED') {
    return 'PAYMENT_NOT_PENDING';
  }
  if (checks.transactionFound.status === 'FAIL') return 'NOT_FOUND';
  if (checks.transactionSucceeded.status === 'FAIL') return 'TRANSACTION_FAILED';
  if (checks.recipient.status === 'FAIL') return 'WRONG_RECIPIENT';
  if (checks.mint.status === 'FAIL') return 'WRONG_MINT';
  if (checks.amount.status === 'FAIL') return 'WRONG_AMOUNT';
  if (checks.reference.status === 'FAIL') return 'REFERENCE_MISMATCH';
  if (checks.finality.status === 'FAIL') return 'NOT_CONFIRMED';
  if (transactionUnavailable) {
    // Finality policy is satisfied but the contents were never readable.
    // Nothing about recipient, mint or amount has actually been verified.
    return 'NOT_CONFIRMED';
  }
  if (checks.duplicate.status === 'FAIL') return 'DUPLICATE';

  const unresolved = Object.values(checks).filter((check) => check.status === 'UNKNOWN');
  if (unresolved.length > 0) return 'NOT_CONFIRMED';
  return 'VALID_PAYMENT';
}

function messageForCode(code: VerificationCode, checks: PaymentChecks): string {
  switch (code) {
    case 'VALID_PAYMENT':
      return 'Payment verified: recipient, mint, amount, execution result and commitment all match, and this signature has not settled before.';
    case 'NOT_FOUND':
      return checks.transactionFound.detail;
    case 'TRANSACTION_FAILED':
      return checks.transactionSucceeded.detail;
    case 'WRONG_RECIPIENT':
      return checks.recipient.detail;
    case 'WRONG_MINT':
      return checks.mint.detail;
    case 'WRONG_AMOUNT':
      return checks.amount.detail;
    case 'REFERENCE_MISMATCH':
      return checks.reference.detail;
    case 'NOT_CONFIRMED':
      return checks.finality.status === 'FAIL'
        ? checks.finality.detail
        : 'Transaction contents are not available at the required commitment yet, so the payment cannot be verified.';
    case 'DUPLICATE':
      return checks.duplicate.detail;
    case 'PAYMENT_NOT_PENDING':
      return 'The expected payment is expired or canceled and can no longer be settled.';
  }
}
