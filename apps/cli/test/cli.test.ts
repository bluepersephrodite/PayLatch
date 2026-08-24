import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), 'apps', 'cli', 'dist', 'main.js');

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run the built CLI exactly as a developer would.
 *
 * `pretest` builds the workspace, so this exercises the published artifact
 * rather than the TypeScript sources.
 */
async function run(...args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

const RECIPIENT = 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'paylatch-cli-'));
  tempDirs.push(dir);
  return join(dir, 'cli.db');
}

describe('paylatch CLI', () => {
  it('prints usage', async () => {
    const result = await run('help');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('USAGE');
    expect(result.stdout).toContain('reconcile');
  });

  it('exits with a usage error for an unknown command', async () => {
    const result = await run('frobnicate');
    expect(result.code).toBe(64);
    expect(result.stderr).toContain('Unknown command');
  });

  it('exits with a usage error when a required option is missing', async () => {
    const result = await run('verify', '--recipient', RECIPIENT, '--mint', MINT);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain('--amount');
  });

  it('rejects an invalid mint before touching the network', async () => {
    const result = await run(
      'expect',
      '--db',
      tempDb(),
      '--id',
      'order-bad',
      '--recipient',
      RECIPIENT,
      '--mint',
      'USDC',
      '--amount',
      '1000',
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('INVALID_INPUT');
  });

  it('registers, reads back and lists an expected payment', async () => {
    const db = tempDb();
    const created = await run(
      'expect',
      '--db', db,
      '--id', 'order-cli',
      '--recipient', RECIPIENT,
      '--mint', MINT,
      '--amount', '10000000',
      '--commitment', 'finalized',
    );
    expect(created.code).toBe(0);
    expect(created.stdout).toContain('Expected payment registered');

    const fetched = await run('get', '--db', db, '--id', 'order-cli', '--json');
    expect(fetched.code).toBe(0);
    const payment = JSON.parse(fetched.stdout) as {
      id: string;
      status: string;
      amount: string;
      requiredCommitment: string;
    };
    expect(payment.id).toBe('order-cli');
    expect(payment.status).toBe('PENDING');
    // Amounts serialize as decimal strings, never as JSON numbers.
    expect(payment.amount).toBe('10000000');
    expect(payment.requiredCommitment).toBe('finalized');

    const listed = await run('list', '--db', db, '--status', 'PENDING', '--json');
    expect(JSON.parse(listed.stdout)).toHaveLength(1);
  });

  it('reports a missing payment', async () => {
    const result = await run('get', '--db', tempDb(), '--id', 'nope');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No such payment');
  });

  it('shows an empty settlement outbox', async () => {
    const result = await run('events', '--db', tempDb());
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('no settlement events');
  });

  it('persists a payment across separate CLI invocations', async () => {
    const db = tempDb();
    await run(
      'expect', '--db', db, '--id', 'order-persist',
      '--recipient', RECIPIENT, '--mint', MINT, '--amount', '250000',
    );
    const signature =
      '5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto';
    const attached = await run('attach', '--db', db, '--id', 'order-persist', '--signature', signature);
    expect(attached.code).toBe(0);

    const fetched = await run('get', '--db', db, '--id', 'order-persist', '--json');
    const payment = JSON.parse(fetched.stdout) as { candidateSignature: string };
    expect(payment.candidateSignature).toBe(signature);
  });
});
