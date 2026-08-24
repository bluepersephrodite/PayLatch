/**
 * Capture real Solana RPC data into test fixtures.
 *
 * Fixtures in this project are actual devnet responses, not hand-written
 * objects, so unit tests exercise the same shapes production sees. Re-run with:
 *
 *   npx tsx scripts/capture-fixtures.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RpcTransactionSource, extractCredits, toJson, type TransactionLookup } from '@paylatch/core';

const ENDPOINT = process.env['SOLANA_RPC_URL'] ?? 'https://api.devnet.solana.com';
const OUT_DIR = join(import.meta.dirname, '..', 'packages', 'core', 'test', 'fixtures');

interface Fixture {
  readonly description: string;
  readonly capturedAt: string;
  readonly endpoint: string;
  readonly signature: string;
  readonly lookup: TransactionLookup;
}

async function capture(
  source: RpcTransactionSource,
  name: string,
  signature: string,
  description: string,
): Promise<Fixture | null> {
  const lookup = await source.lookupTransaction(signature);
  if (lookup.status === null && lookup.transaction === null) {
    console.error(`  ! ${name}: signature not found, skipping`);
    return null;
  }
  const fixture: Fixture = {
    description,
    capturedAt: new Date().toISOString(),
    endpoint: ENDPOINT,
    signature,
    lookup,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, `${name}.json`), `${toJson(fixture, 2)}\n`);
  const credits = lookup.transaction === null ? [] : extractCredits(lookup.transaction);
  console.log(
    `  + ${name}.json  status=${lookup.status?.confirmationStatus ?? 'none'} ` +
      `err=${lookup.transaction?.meta.err === null ? 'none' : 'YES'} credits=${credits.length}`,
  );
  return fixture;
}

const args = process.argv.slice(2);
if (args.length % 3 !== 0 || args.length === 0) {
  console.error('usage: capture-fixtures.ts <name> <signature> <description> [...]');
  process.exit(1);
}

const source = new RpcTransactionSource({ endpoint: ENDPOINT });
console.log(`Capturing from ${ENDPOINT}`);
for (let i = 0; i < args.length; i += 3) {
  const [name, signature, description] = [args[i]!, args[i + 1]!, args[i + 2]!];
  await capture(source, name, signature, description);
}
