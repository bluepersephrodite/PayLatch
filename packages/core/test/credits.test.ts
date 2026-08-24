import { describe, expect, it } from 'vitest';

import { NATIVE_SOL_MINT } from '../src/constants.js';
import {
  extractCredits,
  extractNativeCredits,
  extractTokenCredits,
  selectRecipientCredits,
  sumCreditsForMint,
} from '../src/solana/credits.js';
import { FIXTURES, fixtureLookup, loadFixture } from './helpers/fixtures.js';

function transactionOf(name: string) {
  const transaction = fixtureLookup(name).transaction;
  if (transaction === null) throw new Error(`fixture ${name} has no transaction`);
  return transaction;
}

describe('SPL token credit extraction (real devnet data)', () => {
  const fx = FIXTURES.splFinalized;

  it('extracts the exact base-unit credit from a real transfer', () => {
    const credits = extractTokenCredits(transactionOf(fx.name));
    expect(credits).toHaveLength(1);
    const credit = credits[0]!;
    expect(credit.amount).toBe(fx.amount);
    expect(credit.mint).toBe(fx.mint);
    expect(credit.owner).toBe(fx.ownerRecipient);
    expect(credit.account).toBe(fx.tokenAccount);
    expect(credit.decimals).toBe(fx.decimals);
  });

  it('attributes the credit to the wallet owner', () => {
    const credits = selectRecipientCredits(
      extractCredits(transactionOf(fx.name)),
      fx.ownerRecipient,
    );
    expect(credits).toHaveLength(1);
    expect(credits[0]!.matchedBy).toBe('owner');
    expect(sumCreditsForMint(credits, fx.mint)).toBe(fx.amount);
  });

  it('also attributes the credit when the token account itself is registered', () => {
    const credits = selectRecipientCredits(
      extractCredits(transactionOf(fx.name)),
      fx.tokenAccount,
    );
    expect(credits).toHaveLength(1);
    expect(credits[0]!.matchedBy).toBe('tokenAccount');
  });

  it('attributes nothing to an address the transaction never credited', () => {
    const credits = selectRecipientCredits(
      extractCredits(transactionOf(fx.name)),
      FIXTURES.splConfirmed.ownerRecipient,
    );
    expect(credits).toEqual([]);
  });

  it('reports zero for a mint the recipient did not receive', () => {
    const credits = selectRecipientCredits(
      extractCredits(transactionOf(fx.name)),
      fx.ownerRecipient,
    );
    expect(sumCreditsForMint(credits, NATIVE_SOL_MINT)).toBe(0n);
  });

  it('never produces a float', () => {
    for (const credit of extractCredits(transactionOf(fx.name))) {
      expect(typeof credit.amount).toBe('bigint');
    }
  });
});

describe('failed transactions (real devnet data)', () => {
  it('yields no credits even though the transaction contains a transfer instruction', () => {
    // This transaction failed with InstructionError but is still on the ledger
    // with a well-formed spl-token transfer in its inner instructions. Balance
    // deltas are zero because the runtime rolled everything back.
    const credits = extractCredits(transactionOf(FIXTURES.splFailed.name));
    expect(credits).toEqual([]);
  });

  it('reports the on-chain error as plain JSON', () => {
    const lookup = fixtureLookup(FIXTURES.splFailed.name);
    expect(lookup.transaction!.meta.err).toEqual({ InstructionError: [0, { Custom: 1 }] });
    // Must survive JSON.stringify: the RPC client decodes these fields as bigint.
    expect(() => JSON.stringify(lookup.transaction!.meta.err)).not.toThrow();
  });
});

describe('native SOL credit extraction (real devnet data)', () => {
  it('extracts a real lamport credit', () => {
    const fx = FIXTURES.nativeTransfer;
    const credits = extractNativeCredits(transactionOf(fx.name)).filter(
      (credit) => credit.account === fx.recipient,
    );
    expect(credits).toHaveLength(1);
    expect(credits[0]!.amount).toBe(fx.lamports);
    expect(credits[0]!.mint).toBe(NATIVE_SOL_MINT);
    expect(credits[0]!.decimals).toBe(9);
    expect(credits[0]!.matchedBy).toBe('native');
  });

  it('reports no credit for a self-transfer that only paid a fee', () => {
    // The fee payer sent lamports to itself. After adding back the fee it paid,
    // the net change is zero, so nothing was actually received.
    const fx = FIXTURES.nativeSelfTransfer;
    const credits = selectRecipientCredits(
      extractCredits(transactionOf(fx.name)),
      fx.account,
    );
    expect(credits).toEqual([]);
  });
});

describe('fixture integrity', () => {
  it('every fixture is a captured devnet response', () => {
    for (const name of [
      'spl-transfer-finalized',
      'spl-transfer-confirmed',
      'spl-transfer-failed',
      'native-transfer',
      'native-self-transfer',
    ]) {
      const fixture = loadFixture(name);
      expect(fixture.endpoint).toContain('devnet');
      // base58 signatures are 86-88 characters; leading zero bytes shorten the encoding.
      expect(fixture.signature.length).toBeGreaterThanOrEqual(86);
      expect(fixture.signature.length).toBeLessThanOrEqual(88);
      expect(fixture.lookup.status).not.toBeNull();
    }
  });
});
