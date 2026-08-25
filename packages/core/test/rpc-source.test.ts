import { describe, expect, it, vi } from 'vitest';

import { RpcError } from '../src/errors.js';
import { RpcTransactionSource } from '../src/solana/rpc-source.js';
import { loadFixture, FIXTURES } from './helpers/fixtures.js';

/**
 * Retry behaviour is exercised with an injected RPC client so it can be tested
 * deterministically, without depending on a live endpoint actually throttling.
 */

interface Sendable<T> {
  send: () => Promise<T>;
}

function rateLimitError(): Error {
  const error = new Error('HTTP error (429): Too Many Requests');
  Object.assign(error, { context: { statusCode: 429 } });
  return error;
}

function fakeRpc(handlers: {
  getSignatureStatuses?: () => Promise<unknown>;
  getTransaction?: () => Promise<unknown>;
  getSignaturesForAddress?: () => Promise<unknown>;
}) {
  const wrap =
    <T>(fn?: () => Promise<T>) =>
    (): Sendable<T> => ({
      send: () => (fn ? fn() : Promise.reject(new Error('not stubbed'))),
    });
  return {
    getSignatureStatuses: wrap(handlers.getSignatureStatuses),
    getTransaction: wrap(handlers.getTransaction),
    getSignaturesForAddress: wrap(handlers.getSignaturesForAddress),
  } as unknown as NonNullable<ConstructorParameters<typeof RpcTransactionSource>[0]>['rpc'];
}

describe('RPC retry behaviour', () => {
  it('retries a rate-limited request and succeeds', async () => {
    const fixture = loadFixture(FIXTURES.splFinalized.name);
    const statuses = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(rateLimitError())
      .mockResolvedValue({ value: [fixture.lookup.status] });
    const transaction = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);

    const source = new RpcTransactionSource({
      rpc: fakeRpc({ getSignatureStatuses: statuses, getTransaction: transaction }),
      retryBaseDelayMs: 1,
    });

    const lookup = await source.lookupTransaction(FIXTURES.splFinalized.signature);
    expect(statuses).toHaveBeenCalledTimes(2);
    expect(lookup.status?.confirmationStatus).toBe('finalized');
  });

  it('raises an error instead of reporting NOT_FOUND when retries are exhausted', async () => {
    const source = new RpcTransactionSource({
      rpc: fakeRpc({
        getSignatureStatuses: () => Promise.reject(rateLimitError()),
        getTransaction: () => Promise.reject(rateLimitError()),
      }),
      maxRetries: 1,
      retryBaseDelayMs: 1,
    });

    // A throttled lookup must never be mistaken for "this payment does not
    // exist"; that would make an unpaid order look identical to a paid one.
    await expect(
      source.lookupTransaction(FIXTURES.splFinalized.signature),
    ).rejects.toBeInstanceOf(RpcError);
  });

  it('does not retry a non-transient error', async () => {
    const statuses = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValue(new Error('Invalid param: WrongSize'));
    const source = new RpcTransactionSource({
      rpc: fakeRpc({
        getSignatureStatuses: statuses,
        getTransaction: () => Promise.resolve(null),
      }),
      maxRetries: 3,
      retryBaseDelayMs: 1,
    });

    await expect(
      source.lookupTransaction(FIXTURES.splFinalized.signature),
    ).rejects.toBeInstanceOf(RpcError);
    expect(statuses).toHaveBeenCalledTimes(1);
  });

  it('raises a clear configuration error where `process` does not exist', () => {
    // A browser has no `process` binding. Reading it unguarded would throw a
    // ReferenceError/TypeError instead of the actionable error this class raises.
    //
    // Only the missing-endpoint path is asserted here: constructing WITH an
    // endpoint cannot be exercised without `process` under Node, because kit's
    // Node build reads process.env itself. The browser build does not, which the
    // bundled output verifies (apps/web/public/app.js contains no node builtins).
    vi.stubGlobal('process', undefined);
    try {
      let thrown: unknown;
      try {
        new RpcTransactionSource();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RpcError);
      expect((thrown as Error).message).toMatch(/No Solana RPC endpoint configured/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requires an endpoint', () => {
    const saved = process.env['SOLANA_RPC_URL'];
    delete process.env['SOLANA_RPC_URL'];
    try {
      expect(() => new RpcTransactionSource()).toThrow(/No Solana RPC endpoint configured/);
    } finally {
      if (saved !== undefined) process.env['SOLANA_RPC_URL'] = saved;
    }
  });
});

describe('RPC response validation', () => {
  it('rejects a transaction response with no meta', async () => {
    const source = new RpcTransactionSource({
      rpc: fakeRpc({
        getSignatureStatuses: () => Promise.resolve({ value: [null] }),
        getTransaction: () => Promise.resolve({ slot: 1, transaction: { message: {} } }),
      }),
      retryBaseDelayMs: 1,
    });
    await expect(
      source.lookupTransaction(FIXTURES.splFinalized.signature),
    ).rejects.toThrow(/no meta/);
  });
});
