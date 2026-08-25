/**
 * Browser entry point.
 *
 * The entire PayLatch engine runs client-side: the browser talks to a public
 * Solana RPC endpoint directly, and verification is the same code the library
 * ships. Nothing is proxied through a server, so there is no backend to trust,
 * to pay for, or to leak what you type.
 *
 * Settlement here uses MemoryPaymentStore, which is exactly-once within this
 * page but forgets everything on reload. Real fulfilment needs a durable store.
 */
import {
  CHECK_ORDER,
  MemoryPaymentStore,
  PayLatch,
  PayLatchError,
  RpcTransactionSource,
  formatBaseUnits,
  type CheckName,
  type CommitmentLevel,
  type SettlementResult,
  type VerificationResult,
} from '@paylatch/core';

import { EXAMPLES, type DemoExample } from './examples.js';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`missing #${id}`);
  return el as T;
};

const els = {
  chips: $<HTMLDivElement>('chips'),
  blurb: $<HTMLParagraphElement>('blurb'),
  signature: $<HTMLInputElement>('signature'),
  recipient: $<HTMLInputElement>('recipient'),
  mint: $<HTMLInputElement>('mint'),
  amount: $<HTMLInputElement>('amount'),
  cluster: $<HTMLSelectElement>('cluster'),
  commitment: $<HTMLSelectElement>('commitment'),
  run: $<HTMLButtonElement>('run'),
  latchBtn: $<HTMLButtonElement>('latchBtn'),
  hint: $<HTMLSpanElement>('hint'),
  out: $<HTMLDivElement>('out'),
};

const LABELS: Record<CheckName, string> = {
  transactionFound: 'Transaction',
  transactionSucceeded: 'Execution',
  recipient: 'Recipient',
  mint: 'Mint',
  amount: 'Amount',
  reference: 'Reference',
  finality: 'Finality',
  duplicate: 'Duplicate',
};

/** Short verdict per check. `duplicate` is inverted: PASS means "not a duplicate". */
function verdictText(name: CheckName, status: string, result: VerificationResult): string {
  if (name === 'duplicate') {
    return status === 'PASS' ? 'NO' : status === 'FAIL' ? 'YES' : status;
  }
  if (status === 'SKIPPED') return 'n/a';
  if (status === 'UNKNOWN') return 'UNKNOWN';
  const pass = status === 'PASS';
  switch (name) {
    case 'transactionFound':
      return pass ? 'FOUND' : 'NOT FOUND';
    case 'transactionSucceeded':
      return pass ? 'SUCCESS' : 'FAILED';
    case 'finality':
      return pass ? (result.observed?.confirmationStatus ?? 'OK').toUpperCase() : 'PENDING';
    default:
      return pass ? 'MATCH' : 'MISMATCH';
  }
}

function detailText(name: CheckName, result: VerificationResult): string {
  const observed = result.observed;
  if (name === 'amount' && observed !== null) {
    const decimals = observed.matchedMintCredits[0]?.decimals;
    const got = observed.observedAmount;
    const want = result.expected.amount;
    const pretty = decimals === undefined ? '' : ` (${formatBaseUnits(got, decimals)})`;
    return got === want
      ? `received ${got.toString()}${pretty}`
      : `expected ${want.toString()}, received ${got.toString()}${pretty}`;
  }
  return result.checks[name].detail;
}

const escape = (text: string): string =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function renderResult(result: VerificationResult, extra = ''): void {
  const safe = result.safeToFulfill;
  const rows = CHECK_ORDER.filter(
    (name) => !(name === 'reference' && result.checks[name].status === 'SKIPPED'),
  )
    .map((name) => {
      const status = result.checks[name].status;
      return `<tr><td class="k">${LABELS[name]}</td>
        <td class="v ${status}">${verdictText(name, status, result)}</td>
        <td class="d">${escape(detailText(name, result))}</td></tr>`;
    })
    .join('');

  els.out.innerHTML = `
    <div class="verdict ${safe ? 'pass' : 'fail'}">
      <b>${safe ? 'SAFE TO FULFIL' : 'NOT SAFE TO FULFIL'}</b>
      <span class="code">${result.code}</span>
      <span class="code">settlementState: ${result.settlementState}</span>
    </div>
    <table>${rows}</table>
    ${safe ? '' : `<div class="msg">${escape(result.message)}</div>`}
    ${extra}`;
}

function currentInputs() {
  return {
    signature: els.signature.value.trim(),
    recipient: els.recipient.value.trim(),
    mint: els.mint.value.trim(),
    amount: els.amount.value.trim(),
    endpoint: els.cluster.value,
    commitment: els.commitment.value as CommitmentLevel,
  };
}

function newLatch(endpoint: string): PayLatch {
  return new PayLatch({
    store: new MemoryPaymentStore(),
    source: new RpcTransactionSource({ endpoint, maxRetries: 4, retryBaseDelayMs: 400 }),
  });
}

function showError(error: unknown): void {
  const message =
    error instanceof PayLatchError
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
  els.out.innerHTML = `<div class="verdict fail"><b>Could not verify</b></div>
    <div class="msg">${escape(message)}</div>`;
}

async function busy<T>(button: HTMLButtonElement, label: string, work: () => Promise<T>) {
  const original = button.textContent;
  button.disabled = true;
  els.run.disabled = true;
  els.latchBtn.disabled = true;
  button.textContent = label;
  els.hint.textContent = 'querying Solana…';
  try {
    return await work();
  } finally {
    button.textContent = original;
    button.disabled = false;
    els.run.disabled = false;
    els.latchBtn.disabled = false;
    els.hint.textContent = '';
  }
}

async function verify(): Promise<void> {
  const input = currentInputs();
  await busy(els.run, 'Verifying…', async () => {
    try {
      const latch = newLatch(input.endpoint);
      await latch.expectPayment({
        id: 'demo',
        recipient: input.recipient,
        mint: input.mint,
        amount: input.amount,
        requiredCommitment: input.commitment,
      });
      renderResult(await latch.verifyPayment({ paymentId: 'demo', signature: input.signature }));
    } catch (error) {
      showError(error);
    }
  });
}

/**
 * Settle the same payment twice, to show the latch.
 *
 * The first call authorizes fulfilment. Every later call — a retried webhook, a
 * second worker, a double-clicked button — is refused.
 */
async function settleTwice(): Promise<void> {
  const input = currentInputs();
  await busy(els.latchBtn, 'Settling…', async () => {
    try {
      const latch = newLatch(input.endpoint);
      await latch.expectPayment({
        id: 'demo',
        recipient: input.recipient,
        mint: input.mint,
        amount: input.amount,
        requiredCommitment: input.commitment,
      });

      const attempts: SettlementResult[] = [];
      for (let i = 0; i < 3; i += 1) {
        attempts.push(await latch.settlePayment({ paymentId: 'demo', signature: input.signature }));
      }
      const events = await latch.listEvents();
      const shipped = attempts.filter((attempt) => attempt.safeToFulfill).length;

      const list = attempts
        .map(
          (attempt, i) =>
            `<li>call ${i + 1} &rarr; <span class="mono ${attempt.safeToFulfill ? 'PASS' : 'FAIL'}">${
              attempt.outcome
            }</span>, safeToFulfill=<b>${attempt.safeToFulfill}</b>${
              attempt.safeToFulfill ? ' &nbsp;&larr; the order ships here, once' : ''
            }</li>`,
        )
        .join('');

      renderResult(
        attempts[0]!.verification,
        `<div class="latch">
           <h4>Settled three times</h4>
           <ol>${list}</ol>
           <p style="margin:10px 0 0;color:var(--dim);font-size:13px">
             Fulfilments authorized: <b>${shipped}</b> &nbsp;·&nbsp;
             settlement events recorded: <b>${events.length}</b>.
             ${
               attempts[0]!.safeToFulfill
                 ? 'A retried webhook cannot ship this order again.'
                 : 'Nothing settled, because verification did not pass — so the signature was never consumed and a correct payment can still settle this order later.'
             }
           </p>
         </div>`,
      );
    } catch (error) {
      showError(error);
    }
  });
}

function applyExample(example: DemoExample): void {
  els.signature.value = example.signature;
  els.recipient.value = example.recipient;
  els.mint.value = example.mint;
  els.amount.value = example.amount;
  els.commitment.value = example.commitment;
  els.cluster.value = 'https://api.devnet.solana.com';
  els.blurb.textContent = example.blurb;
  for (const chip of els.chips.querySelectorAll('button')) {
    chip.setAttribute('aria-pressed', String(chip.dataset['id'] === example.id));
  }
  els.out.innerHTML = '';
}

for (const example of EXAMPLES) {
  const chip = document.createElement('button');
  chip.className = 'chip';
  chip.type = 'button';
  chip.textContent = example.label;
  chip.dataset['id'] = example.id;
  chip.setAttribute('aria-pressed', 'false');
  chip.addEventListener('click', () => applyExample(example));
  els.chips.append(chip);
}

els.run.addEventListener('click', () => void verify());
els.latchBtn.addEventListener('click', () => void settleTwice());
for (const field of [els.signature, els.recipient, els.mint, els.amount]) {
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void verify();
  });
}

applyExample(EXAMPLES[0]!);
