#!/usr/bin/env node
/**
 * Devnet proof runner.
 *
 * Originates a real SPL token payment on Solana devnet and drives it through
 * the PayLatch engine end to end: register expectation, pay, verify, settle
 * exactly once, then prove the negative cases against that same real
 * transaction.
 *
 * This is the only package in the repository that signs anything.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMintInstruction,
  getMintSize,
  getMintToInstruction,
  getTransferCheckedInstruction,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { getCreateAccountInstruction } from '@solana-program/system';
import {
  AccountRole,
  createSolanaRpc,
  generateKeyPairSigner,
  type Address,
  type Instruction,
} from '@solana/kit';
import { PayLatch, RpcTransactionSource, toJson, type SettlementResult } from '@paylatch/core';
import { SqlitePaymentStore } from '@paylatch/core/sqlite';

import { getLamports, sendTransaction, waitForCommitment } from './send.js';
import {
  generateKeypairBytes,
  keypairPath,
  loadSigner,
  saveKeypair,
} from './wallet.js';

const RPC_URL = process.env['SOLANA_RPC_URL'] ?? 'https://api.devnet.solana.com';
const DECIMALS = 6;
const PAYMENT_AMOUNT = 2_500_000n; // 2.5 tokens at 6 decimals
const MINT_SUPPLY = 1_000_000_000n;
const MINIMUM_LAMPORTS = 50_000_000n; // 0.05 SOL
const PROOF_DB = '.devnet/proof.db';
const PROOF_OUTPUT = 'docs/devnet-proof.json';

const log = (message = ''): void => {
  process.stdout.write(`${message}\n`);
};

const step = (index: number, message: string): void => log(`\n[${index}] ${message}`);

function fundingInstructions(payerAddress: string, balance: bigint): string {
  return [
    '',
    '='.repeat(72),
    'ACTION REQUIRED: the devnet payer account needs SOL before this proof can run.',
    '='.repeat(72),
    '',
    `  Payer address : ${payerAddress}`,
    `  Current balance: ${balance.toString()} lamports`,
    `  Required       : ${MINIMUM_LAMPORTS.toString()} lamports (0.05 SOL)`,
    '',
    'Fund it with either of these:',
    '',
    `  1. Web faucet: open https://faucet.solana.com, choose devnet, paste`,
    `     ${payerAddress}`,
    '     and request 1 SOL. (It requires a browser and a captcha.)',
    '',
    '  2. Solana CLI, if installed and authenticated:',
    `       solana airdrop 1 ${payerAddress} --url devnet`,
    '',
    'Then re-run:',
    '',
    '       npm run devnet:proof',
    '',
    'Note: the public devnet RPC faucet (requestAirdrop) is rate limited per IP',
    'and is currently returning HTTP 429 from this machine, which is why this',
    'step cannot be automated here.',
    '='.repeat(72),
    '',
  ].join('\n');
}

async function commandKeygen(force: boolean): Promise<number> {
  const path = keypairPath();
  if (existsSync(path) && !force) {
    const signer = await loadSigner(path);
    log(`Keypair already exists at ${path}`);
    log(`  address: ${signer.address}`);
    log('Pass --force to overwrite it.');
    return 0;
  }
  const bytes = generateKeypairBytes();
  saveKeypair(path, bytes);
  const signer = await loadSigner(path);
  log(`Wrote a new devnet keypair to ${path} (mode 0600, gitignored).`);
  log(`  address: ${signer.address}`);
  log('');
  log('This key controls devnet funds only. Never reuse it on mainnet.');
  return 0;
}

async function commandStatus(): Promise<number> {
  const path = keypairPath();
  if (!existsSync(path)) {
    log(`No keypair at ${path}. Run: npm run devnet:keygen`);
    return 1;
  }
  const signer = await loadSigner(path);
  const rpc = createSolanaRpc(RPC_URL);
  const balance = await getLamports(rpc, signer.address);
  log(`endpoint : ${RPC_URL}`);
  log(`payer    : ${signer.address}`);
  log(`balance  : ${balance.toString()} lamports`);
  log(`funded   : ${balance >= MINIMUM_LAMPORTS ? 'yes' : 'NO'}`);
  if (balance < MINIMUM_LAMPORTS) log(fundingInstructions(signer.address, balance));
  return balance >= MINIMUM_LAMPORTS ? 0 : 3;
}

interface ProofEvidence {
  network: string;
  endpoint: string;
  generatedAt: string;
  payer: string;
  mint: string;
  decimals: number;
  recipient: string;
  recipientTokenAccount: string;
  reference: string;
  expectedAmountBaseUnits: string;
  setupSignatures: { createMint: string; mintSupply: string; createRecipientAta: string };
  payment: { signature: string; slot: string; confirmationStatus: string };
  results: Record<string, unknown>;
}

async function commandRun(): Promise<number> {
  const path = keypairPath();
  if (!existsSync(path)) {
    log(`No payer keypair at ${path}.`);
    log('Run `npm run devnet:keygen` first, then fund the printed address.');
    return 1;
  }

  const payer = await loadSigner(path);
  const rpc = createSolanaRpc(RPC_URL);
  const source = new RpcTransactionSource({ endpoint: RPC_URL });

  log(`PayLatch devnet proof`);
  log(`  endpoint : ${RPC_URL}`);
  log(`  payer    : ${payer.address}`);

  const balance = await getLamports(rpc, payer.address);
  log(`  balance  : ${balance.toString()} lamports`);
  if (balance < MINIMUM_LAMPORTS) {
    process.stderr.write(fundingInstructions(payer.address, balance));
    return 3;
  }

  // --- 1. create a fresh SPL mint ------------------------------------------
  step(1, 'Creating a fresh SPL token mint');
  const mint = await generateKeyPairSigner();
  const mintSpace = BigInt(getMintSize());
  const mintRent = await rpc.getMinimumBalanceForRentExemption(mintSpace).send();
  const createMintSignature = await sendTransaction(rpc, payer, [
    getCreateAccountInstruction({
      payer,
      newAccount: mint,
      lamports: mintRent,
      space: mintSpace,
      programAddress: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeMintInstruction({
      mint: mint.address,
      decimals: DECIMALS,
      mintAuthority: payer.address,
    }),
  ]);
  await waitForCommitment(source, createMintSignature, { commitment: 'confirmed' });
  log(`    mint      ${mint.address}`);
  log(`    signature ${createMintSignature}`);

  // --- 2. mint supply to the payer -----------------------------------------
  step(2, 'Minting supply to the payer');
  const [payerAta] = await findAssociatedTokenPda({
    owner: payer.address,
    mint: mint.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const mintSupplySignature = await sendTransaction(rpc, payer, [
    getCreateAssociatedTokenIdempotentInstruction({
      payer,
      ata: payerAta,
      owner: payer.address,
      mint: mint.address,
    }),
    getMintToInstruction({
      mint: mint.address,
      token: payerAta,
      mintAuthority: payer,
      amount: MINT_SUPPLY,
    }),
  ]);
  await waitForCommitment(source, mintSupplySignature, { commitment: 'confirmed' });
  log(`    payer ATA ${payerAta}`);
  log(`    signature ${mintSupplySignature}`);

  // --- 3. prepare a merchant recipient -------------------------------------
  step(3, 'Creating the recipient token account');
  const recipient = await generateKeyPairSigner();
  const [recipientAta] = await findAssociatedTokenPda({
    owner: recipient.address,
    mint: mint.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const createAtaSignature = await sendTransaction(rpc, payer, [
    getCreateAssociatedTokenIdempotentInstruction({
      payer,
      ata: recipientAta,
      owner: recipient.address,
      mint: mint.address,
    }),
  ]);
  await waitForCommitment(source, createAtaSignature, { commitment: 'confirmed' });
  log(`    recipient ${recipient.address}`);
  log(`    ATA       ${recipientAta}`);

  // --- 4. register the expectation BEFORE paying ---------------------------
  step(4, 'Registering the expected payment in PayLatch');
  mkdirSync(dirname(resolve(PROOF_DB)), { recursive: true });
  const store = new SqlitePaymentStore(resolve(PROOF_DB));
  const latch = new PayLatch({ store, source });

  const reference = await generateKeyPairSigner();
  const orderId = `devnet-proof-${Date.now()}`;
  await latch.expectPayment({
    id: orderId,
    recipient: recipient.address,
    mint: mint.address,
    amount: PAYMENT_AMOUNT,
    requiredCommitment: 'finalized',
    reference: reference.address,
    metadata: { proof: true },
  });
  log(`    order     ${orderId}`);
  log(`    expects   ${PAYMENT_AMOUNT.toString()} base units of ${mint.address}`);
  log(`    reference ${reference.address}`);

  // --- 5. the customer pays -------------------------------------------------
  step(5, 'Paying on chain');
  const paymentSignature = await sendTransaction(rpc, payer, [
    withReference(
      getTransferCheckedInstruction({
        source: payerAta,
        mint: mint.address,
        destination: recipientAta,
        authority: payer,
        amount: PAYMENT_AMOUNT,
        decimals: DECIMALS,
      }),
      reference.address,
    ),
  ]);
  log(`    signature ${paymentSignature}`);
  log('    waiting for finalized commitment...');
  const paidLookup = await waitForCommitment(source, paymentSignature, {
    commitment: 'finalized',
    timeoutMs: 180_000,
  });
  log(`    status    ${paidLookup.status?.confirmationStatus} in slot ${paidLookup.transaction?.slot}`);

  const results: Record<string, unknown> = {};

  // --- 6. settle exactly once ----------------------------------------------
  step(6, 'Settling the payment');
  const settled = await latch.settlePayment({ paymentId: orderId, signature: paymentSignature });
  report('settle #1', settled);
  results['settle_first'] = summarize(settled);
  if (!settled.safeToFulfill) {
    process.stderr.write('\nPROOF FAILED: a genuine payment was not accepted.\n');
    await store.close();
    return 1;
  }

  const replay = await latch.settlePayment({ paymentId: orderId, signature: paymentSignature });
  report('settle #2 (replay)', replay);
  results['settle_replay'] = summarize(replay);
  if (replay.safeToFulfill) {
    process.stderr.write('\nPROOF FAILED: the same payment settled twice.\n');
    await store.close();
    return 1;
  }

  // --- 7. negative cases against the same real transaction -----------------
  step(7, 'Negative cases against the same real transaction');
  const negatives: [string, Parameters<PayLatch['expectPayment']>[0], string][] = [
    [
      'wrong-amount',
      {
        recipient: recipient.address,
        mint: mint.address,
        amount: PAYMENT_AMOUNT + 1n,
        reference: reference.address,
      },
      'WRONG_AMOUNT',
    ],
    [
      'wrong-mint',
      {
        recipient: recipient.address,
        mint: 'So11111111111111111111111111111111111111112',
        amount: PAYMENT_AMOUNT,
      },
      'WRONG_MINT',
    ],
    [
      'wrong-recipient',
      { recipient: payer.address, mint: mint.address, amount: PAYMENT_AMOUNT },
      'WRONG_RECIPIENT',
    ],
    [
      'missing-reference',
      {
        recipient: recipient.address,
        mint: mint.address,
        amount: PAYMENT_AMOUNT,
        reference: (await generateKeyPairSigner()).address,
      },
      'REFERENCE_MISMATCH',
    ],
  ];

  let negativesPassed = true;
  for (const [name, input, expectedCode] of negatives) {
    const id = `${orderId}-${name}`;
    await latch.expectPayment({ ...input, id });
    const outcome = await latch.settlePayment({ paymentId: id, signature: paymentSignature });
    const ok = outcome.code === expectedCode && !outcome.safeToFulfill;
    negativesPassed &&= ok;
    log(
      `    ${ok ? 'OK  ' : 'FAIL'} ${name.padEnd(18)} expected ${expectedCode.padEnd(20)} got ${outcome.code}`,
    );
    results[`negative_${name}`] = { expected: expectedCode, actual: outcome.code, ok };
  }

  // --- 8. reconciliation after a simulated outage --------------------------
  step(8, 'Reconciliation after a simulated crash');
  const reconcileOrderId = `${orderId}-reconcile`;
  const reconcileReference = await generateKeyPairSigner();
  await latch.expectPayment({
    id: reconcileOrderId,
    recipient: recipient.address,
    mint: mint.address,
    amount: PAYMENT_AMOUNT,
    requiredCommitment: 'confirmed',
    reference: reconcileReference.address,
  });
  const reconcileSignature = await sendTransaction(rpc, payer, [
    withReference(
      getTransferCheckedInstruction({
        source: payerAta,
        mint: mint.address,
        destination: recipientAta,
        authority: payer,
        amount: PAYMENT_AMOUNT,
        decimals: DECIMALS,
      }),
      reconcileReference.address,
    ),
  ]);
  log(`    paid      ${reconcileSignature}`);
  await waitForCommitment(source, reconcileSignature, { commitment: 'confirmed' });

  // The backend never learned this signature. Close the store to simulate the
  // process dying, then start fresh and let reconciliation find the payment.
  await store.close();
  log('    (process restart simulated: store closed and reopened)');

  const restartedStore = new SqlitePaymentStore(resolve(PROOF_DB));
  const restartedLatch = new PayLatch({ store: restartedStore, source });
  const reconcileReport = await restartedLatch.reconcile({
    paymentIds: [reconcileOrderId],
    discover: true,
  });
  const reconciled = reconcileReport.settled[0];
  const reconcileOk = reconciled?.signature === reconcileSignature;
  log(
    `    ${reconcileOk ? 'OK  ' : 'FAIL'} reconcile discovered and settled: ${
      reconciled?.signature ?? 'nothing'
    }`,
  );
  results['reconcile'] = {
    ok: reconcileOk,
    settled: reconcileReport.settled.map((entry) => entry.signature),
    stillPending: reconcileReport.stillPending.length,
    errors: reconcileReport.errors,
  };

  const events = await restartedStore.listEvents();
  log(`    settlement events recorded: ${events.length}`);
  results['events'] = events.length;
  await restartedStore.close();

  // --- 9. write the evidence file ------------------------------------------
  const evidence: ProofEvidence = {
    network: 'devnet',
    endpoint: RPC_URL,
    generatedAt: new Date().toISOString(),
    payer: payer.address,
    mint: mint.address,
    decimals: DECIMALS,
    recipient: recipient.address,
    recipientTokenAccount: recipientAta,
    reference: reference.address,
    expectedAmountBaseUnits: PAYMENT_AMOUNT.toString(),
    setupSignatures: {
      createMint: createMintSignature,
      mintSupply: mintSupplySignature,
      createRecipientAta: createAtaSignature,
    },
    payment: {
      signature: paymentSignature,
      slot: paidLookup.transaction?.slot ?? '0',
      confirmationStatus: paidLookup.status?.confirmationStatus ?? 'unknown',
    },
    results,
  };
  mkdirSync(dirname(resolve(PROOF_OUTPUT)), { recursive: true });
  writeFileSync(resolve(PROOF_OUTPUT), `${toJson(evidence, 2)}\n`);

  step(9, 'Proof complete');
  log(`    evidence written to ${PROOF_OUTPUT}`);
  log(`    explorer: https://explorer.solana.com/tx/${paymentSignature}?cluster=devnet`);

  const allPassed = settled.safeToFulfill && !replay.safeToFulfill && negativesPassed && reconcileOk;
  log(`\n    RESULT: ${allPassed ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED'}`);
  return allPassed ? 0 : 1;
}

/**
 * Append a Solana Pay style reference key to a transfer instruction.
 *
 * The key is a read-only, non-signer account that the transfer does not
 * otherwise use. Including it makes the transaction discoverable by querying
 * that address's history, which is how reconciliation finds a payment whose
 * signature the backend never received.
 */
function withReference(instruction: Instruction, reference: Address): Instruction {
  return {
    ...instruction,
    accounts: [
      ...(instruction.accounts ?? []),
      { address: reference, role: AccountRole.READONLY },
    ],
  };
}

function report(label: string, result: SettlementResult): void {
  log(
    `    ${label.padEnd(20)} outcome=${result.outcome.padEnd(24)} code=${result.code.padEnd(16)} safeToFulfill=${result.safeToFulfill}`,
  );
}

function summarize(result: SettlementResult): Record<string, unknown> {
  return {
    outcome: result.outcome,
    code: result.code,
    safeToFulfill: result.safeToFulfill,
    signature: result.signature,
    eventId: result.event?.id ?? null,
  };
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: { force: { type: 'boolean', default: false } },
  allowPositionals: true,
});

const command = positionals[0] ?? 'run';
switch (command) {
  case 'keygen':
    process.exitCode = await commandKeygen(values.force);
    break;
  case 'status':
    process.exitCode = await commandStatus();
    break;
  case 'run':
    process.exitCode = await commandRun();
    break;
  default:
    process.stderr.write(`Unknown command "${command}". Use: keygen | status | run\n`);
    process.exitCode = 64;
}
