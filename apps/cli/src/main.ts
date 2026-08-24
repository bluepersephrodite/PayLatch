#!/usr/bin/env node
import { parseArgs } from 'node:util';

import {
  PayLatch,
  PayLatchError,
  RpcTransactionSource,
  toJson,
  type CommitmentLevel,
  type ExpectPaymentInput,
} from '@paylatch/core';
import { SqlitePaymentStore } from '@paylatch/core/sqlite';

import { bold, dim, green, red, renderPayment, renderVerification, yellow } from './format.js';

const DEFAULT_RPC = 'https://api.devnet.solana.com';
const DEFAULT_DB = 'paylatch.db';

const USAGE = `
${bold('paylatch')} - verify a Solana payment before fulfilling an order

${bold('USAGE')}
  paylatch <command> [options]

${bold('COMMANDS')}
  verify      Check one signature against expectations, without storing anything
  expect      Register an expected payment in the durable store
  settle      Verify a signature and settle the payment exactly once
  attach      Record the signature a customer says they paid with
  get         Show a stored payment
  list        List stored payments
  reconcile   Re-check pending payments against the ledger
  events      Show settlement events (the webhook/fulfilment outbox)

${bold('COMMON OPTIONS')}
  --rpc <url>        Solana RPC endpoint (env SOLANA_RPC_URL, default ${DEFAULT_RPC})
  --db <path>        SQLite file for stateful commands (env PAYLATCH_DB, default ${DEFAULT_DB})
  --json             Emit JSON instead of formatted text
  --verbose          Show the full explanation for every check

${bold('EXAMPLES')}
  ${dim('# One-shot verification against devnet')}
  paylatch verify \\
    --recipient AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ \\
    --mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU \\
    --amount 10000000 \\
    --signature 5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto

  ${dim('# Stateful flow with exactly-once settlement')}
  paylatch expect --id order-1 --recipient <addr> --mint <mint> --amount 10000000
  paylatch settle --id order-1 --signature <sig>
  paylatch settle --id order-1 --signature <sig>   ${dim('# refused: already settled')}
`;

const OPTIONS = {
  id: { type: 'string' },
  recipient: { type: 'string' },
  mint: { type: 'string' },
  amount: { type: 'string' },
  signature: { type: 'string' },
  reference: { type: 'string' },
  commitment: { type: 'string' },
  'expires-in': { type: 'string' },
  status: { type: 'string' },
  rpc: { type: 'string' },
  db: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean', default: false },
  verbose: { type: 'boolean', default: false },
  discover: { type: 'boolean', default: false },
  undelivered: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

class UsageError extends Error {}

function required(values: Values, name: keyof Values & string): string {
  const value = values[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UsageError(`Missing required option --${name}`);
  }
  return value.trim();
}

function commitmentOf(values: Values): CommitmentLevel | undefined {
  const raw = values.commitment;
  if (raw === undefined) return undefined;
  if (raw !== 'confirmed' && raw !== 'finalized' && raw !== 'processed') {
    throw new UsageError(`--commitment must be confirmed or finalized, received "${raw}"`);
  }
  return raw;
}

function expectationFrom(values: Values): ExpectPaymentInput {
  const commitment = commitmentOf(values);
  const expiresIn = values['expires-in'];
  return {
    ...(values.id !== undefined ? { id: values.id } : {}),
    recipient: required(values, 'recipient'),
    mint: required(values, 'mint'),
    amount: required(values, 'amount'),
    ...(commitment !== undefined ? { requiredCommitment: commitment } : {}),
    ...(values.reference !== undefined ? { reference: values.reference } : {}),
    ...(expiresIn !== undefined
      ? { expiresAt: new Date(Date.now() + Number(expiresIn) * 1000) }
      : {}),
  };
}

function makeSource(values: Values): RpcTransactionSource {
  return new RpcTransactionSource({
    endpoint: values.rpc ?? process.env['SOLANA_RPC_URL'] ?? DEFAULT_RPC,
  });
}

function openStore(values: Values, filename?: string): SqlitePaymentStore {
  return new SqlitePaymentStore(filename ?? values.db ?? process.env['PAYLATCH_DB'] ?? DEFAULT_DB);
}

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 1 : 0;
  }

  const { values } = parseArgs({ args: argv.slice(1), options: OPTIONS, allowPositionals: false });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  switch (command) {
    case 'verify':
      return commandVerify(values);
    case 'expect':
      return commandExpect(values);
    case 'settle':
      return commandSettle(values);
    case 'attach':
      return commandAttach(values);
    case 'get':
      return commandGet(values);
    case 'list':
      return commandList(values);
    case 'reconcile':
      return commandReconcile(values);
    case 'events':
      return commandEvents(values);
    default:
      throw new UsageError(`Unknown command "${command}"`);
  }
}

/**
 * One-shot verification.
 *
 * Uses an ephemeral in-memory store so nothing is written to disk. Because that
 * store has no settlement history, the duplicate check can only report what
 * this process knows; the output says so.
 */
async function commandVerify(values: Values): Promise<number> {
  const store = new SqlitePaymentStore(':memory:');
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const payment = await latch.expectPayment({ ...expectationFrom(values), id: 'cli-verify' });
    const result = await latch.verifyPayment({
      paymentId: payment.id,
      signature: required(values, 'signature'),
    });

    if (values.json) {
      process.stdout.write(`${toJson(result, 2)}\n`);
    } else {
      process.stdout.write(renderVerification(result, values.verbose));
      process.stdout.write(
        `  ${dim('Duplicate detection used an ephemeral store. Use `paylatch settle --db <file>` for exactly-once settlement.')}\n\n`,
      );
    }
    return result.safeToFulfill ? 0 : 2;
  } finally {
    await store.close();
  }
}

async function commandExpect(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const payment = await latch.expectPayment(expectationFrom(values));
    if (values.json) process.stdout.write(`${toJson(payment, 2)}\n`);
    else process.stdout.write(`\n${green('Expected payment registered')}\n${renderPayment(payment)}\n\n`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandSettle(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const result = await latch.settlePayment({
      paymentId: required(values, 'id'),
      signature: required(values, 'signature'),
    });

    if (values.json) {
      process.stdout.write(`${toJson(result, 2)}\n`);
      return result.safeToFulfill ? 0 : 2;
    }

    process.stdout.write(renderVerification(result.verification, values.verbose));
    process.stdout.write(`  ${bold('Outcome')}        ${result.outcome}\n`);
    process.stdout.write(
      `  ${bold('safeToFulfill')}  ${result.safeToFulfill ? green('true') : red('false')}\n`,
    );
    if (result.event !== null) {
      process.stdout.write(
        `  ${bold('Event')}          #${result.event.id} ${result.event.type} (${result.event.idempotencyKey})\n`,
      );
    }
    process.stdout.write('\n');
    return result.safeToFulfill ? 0 : 2;
  } finally {
    await store.close();
  }
}

async function commandAttach(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const payment = await latch.attachSignature(
      required(values, 'id'),
      required(values, 'signature'),
    );
    if (values.json) process.stdout.write(`${toJson(payment, 2)}\n`);
    else process.stdout.write(`\n${green('Candidate signature recorded')}\n${renderPayment(payment)}\n\n`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandGet(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const payment = await latch.getPayment(required(values, 'id'));
    if (payment === null) {
      process.stderr.write(`${red('No such payment')}\n`);
      return 1;
    }
    if (values.json) process.stdout.write(`${toJson(payment, 2)}\n`);
    else process.stdout.write(`\n${renderPayment(payment)}\n\n`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandList(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const status = values.status;
    const payments = await store.listPayments({
      ...(status !== undefined ? { status: status as 'PENDING' } : {}),
      limit: values.limit !== undefined ? Number(values.limit) : 50,
    });
    if (values.json) {
      process.stdout.write(`${toJson(payments, 2)}\n`);
      return 0;
    }
    if (payments.length === 0) {
      process.stdout.write(`${dim('no payments')}\n`);
      return 0;
    }
    for (const payment of payments) {
      const marker = payment.status === 'SETTLED' ? green('SETTLED') : yellow(payment.status);
      process.stdout.write(
        `  ${payment.id.padEnd(24)} ${marker.padEnd(18)} ${payment.amount.toString().padStart(14)} ${payment.mint}\n`,
      );
    }
    return 0;
  } finally {
    await store.close();
  }
}

async function commandReconcile(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const latch = new PayLatch({ store, source: makeSource(values) });
    const report = await latch.reconcile({
      discover: values.discover,
      ...(values.id !== undefined ? { paymentIds: [values.id] } : {}),
      ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
    });
    if (values.json) {
      process.stdout.write(`${toJson(report, 2)}\n`);
      return 0;
    }
    process.stdout.write(`\n${bold('Reconciliation')}\n`);
    process.stdout.write(`  checked        ${report.checked}\n`);
    process.stdout.write(`  settled        ${green(String(report.settled.length))}\n`);
    process.stdout.write(`  still pending  ${yellow(String(report.stillPending.length))}\n`);
    process.stdout.write(`  expired        ${report.expired.length}\n`);
    process.stdout.write(`  errors         ${report.errors.length}\n\n`);
    for (const entry of report.settled) {
      process.stdout.write(`  ${green('SETTLED')} ${entry.paymentId} ${dim(entry.signature)}\n`);
    }
    for (const entry of report.stillPending) {
      process.stdout.write(
        `  ${yellow('PENDING')} ${entry.paymentId} ${dim(`${entry.code ?? 'NO_CANDIDATE'}: ${entry.message}`)}\n`,
      );
    }
    for (const entry of report.errors) {
      process.stdout.write(`  ${red('ERROR')}   ${entry.paymentId} ${entry.message}\n`);
    }
    process.stdout.write('\n');
    return report.errors.length > 0 ? 1 : 0;
  } finally {
    await store.close();
  }
}

async function commandEvents(values: Values): Promise<number> {
  const store = openStore(values);
  try {
    const events = await store.listEvents({
      undeliveredOnly: values.undelivered,
      ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
    });
    if (values.json) {
      process.stdout.write(`${toJson(events, 2)}\n`);
      return 0;
    }
    if (events.length === 0) {
      process.stdout.write(`${dim('no settlement events')}\n`);
      return 0;
    }
    for (const event of events) {
      process.stdout.write(
        `  #${String(event.id).padEnd(4)} ${event.type} ${event.paymentId.padEnd(20)} ` +
          `${event.amount.toString().padStart(14)} ${dim(event.signature)}` +
          `${event.deliveredAt === null ? yellow(' [undelivered]') : dim(' [delivered]')}\n`,
      );
    }
    return 0;
  } finally {
    await store.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${red(error.message)}\nRun \`paylatch help\` for usage.\n`);
    process.exitCode = 64;
  } else if (error instanceof PayLatchError) {
    process.stderr.write(`${red(`${error.code}: ${error.message}`)}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`${red(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  }
}
