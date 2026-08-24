import {
  CHECK_ORDER,
  formatBaseUnits,
  type Check,
  type CheckName,
  type PaymentRecord,
  type VerificationResult,
} from '@paylatch/core';

/** ASCII escape, built without embedding a control character in the source. */
const ESC = String.fromCharCode(27);
const RESET = `${ESC}[0m`;

const useColor =
  process.env['NO_COLOR'] === undefined &&
  process.env['TERM'] !== 'dumb' &&
  process.stdout.isTTY === true;

const paint = (code: string, text: string): string =>
  useColor ? `${ESC}[${code}m${text}${RESET}` : text;

export const green = (text: string): string => paint('32', text);
export const red = (text: string): string => paint('31', text);
export const yellow = (text: string): string => paint('33', text);
export const dim = (text: string): string => paint('2', text);
export const bold = (text: string): string => paint('1', text);

const LABELS: Readonly<Record<CheckName, string>> = {
  transactionFound: 'Transaction',
  transactionSucceeded: 'Execution',
  recipient: 'Recipient',
  mint: 'Mint',
  amount: 'Amount',
  reference: 'Reference',
  finality: 'Finality',
  duplicate: 'Duplicate',
};

/**
 * Short verdict per check.
 *
 * `Duplicate` is inverted on purpose: a PASS means the signature has NOT been
 * used before, and printing "PASS" there would read as though a duplicate had
 * been found.
 */
function verdict(name: CheckName, check: Check, result: VerificationResult): string {
  if (name === 'duplicate') {
    switch (check.status) {
      case 'PASS':
        return green('NO');
      case 'FAIL':
        return red('YES');
      default:
        return dim('UNKNOWN');
    }
  }
  if (check.status === 'SKIPPED') return dim('n/a');
  if (check.status === 'UNKNOWN') return yellow('UNKNOWN');

  const pass = check.status === 'PASS';
  const tint = pass ? green : red;
  switch (name) {
    case 'transactionFound':
      return tint(pass ? 'FOUND' : 'NOT FOUND');
    case 'transactionSucceeded':
      return tint(pass ? 'SUCCESS' : 'FAILED');
    case 'finality':
      return tint(pass ? (result.observed?.confirmationStatus ?? 'OK').toUpperCase() : 'PENDING');
    default:
      return tint(pass ? 'MATCH' : 'MISMATCH');
  }
}

const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

function pad(text: string, width: number): string {
  // Width is computed on the uncolored text so ANSI codes do not skew columns.
  const visible = text.replace(ANSI_PATTERN, '');
  return text + ' '.repeat(Math.max(0, width - visible.length));
}

export function renderVerification(result: VerificationResult, verbose: boolean): string {
  const lines: string[] = [];
  lines.push(
    '',
    result.safeToFulfill
      ? green(bold('PAYMENT VERIFIED'))
      : red(bold(`PAYMENT NOT SETTLED  [${result.code}]`)),
    '',
  );

  for (const name of CHECK_ORDER) {
    const check = result.checks[name];
    if (name === 'reference' && check.status === 'SKIPPED' && !verbose) continue;
    const summary = verbose ? check.detail : shortDetail(name, result);
    lines.push(`  ${pad(LABELS[name], 14)}${pad(verdict(name, check, result), 12)}${dim(summary)}`);
  }

  lines.push('');
  lines.push(
    result.safeToFulfill
      ? `  ${green(bold('SAFE TO FULFILL'))}`
      : `  ${red(bold('NOT SAFE TO FULFILL'))}`,
  );
  if (!result.safeToFulfill) lines.push(`  ${dim(result.message)}`);
  lines.push('');
  return lines.join('\n');
}

function shortDetail(name: CheckName, result: VerificationResult): string {
  const observed = result.observed;
  switch (name) {
    case 'transactionFound':
      return observed === null ? 'no record on chain' : `slot ${observed.slot.toString()}`;
    case 'transactionSucceeded':
      return observed?.err != null ? JSON.stringify(observed.err) : '';
    case 'recipient':
      return result.expected.recipient;
    case 'mint':
      return result.expected.mint;
    case 'amount': {
      const decimals = observed?.matchedMintCredits[0]?.decimals;
      const expected = result.expected.amount.toString();
      if (observed === null) return `${expected} expected`;
      const received = observed.observedAmount.toString();
      const suffix =
        decimals === undefined ? '' : ` (${formatBaseUnits(observed.observedAmount, decimals)})`;
      return received === expected
        ? `${received}${suffix}`
        : `expected ${expected}, received ${received}${suffix}`;
    }
    case 'reference':
      return result.expected.reference ?? '';
    case 'finality':
      return `${observed?.confirmationStatus ?? 'unknown'} / required ${result.expected.requiredCommitment}`;
    case 'duplicate':
      return '';
  }
}

export function renderPayment(payment: PaymentRecord): string {
  const rows: [string, string][] = [
    ['id', payment.id],
    ['status', payment.status === 'SETTLED' ? green(payment.status) : yellow(payment.status)],
    ['recipient', payment.recipient],
    ['mint', payment.mint],
    ['amount', `${payment.amount.toString()} base units`],
    ['commitment', payment.requiredCommitment],
    ['reference', payment.reference ?? '-'],
    ['signature', payment.signature ?? '-'],
    ['candidate', payment.candidateSignature ?? '-'],
    ['createdAt', payment.createdAt],
    ['expiresAt', payment.expiresAt ?? '-'],
    ['settledAt', payment.settledAt ?? '-'],
    ['lastOutcome', payment.lastOutcome ?? '-'],
  ];
  return rows.map(([key, value]) => `  ${pad(key, 14)}${value}`).join('\n');
}
