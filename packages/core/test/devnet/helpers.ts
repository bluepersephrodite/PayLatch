import { RpcTransactionSource } from '../../src/solana/rpc-source.js';

export const ENDPOINT = process.env['SOLANA_RPC_URL'] ?? 'https://api.devnet.solana.com';
export const ENABLED = process.env['PAYLATCH_DEVNET'] === '1';

/**
 * An RPC source tuned for a shared public endpoint.
 *
 * The default retry budget suits an application talking to its own provider.
 * These tests talk to `api.devnet.solana.com`, which throttles hard, so they
 * back off for considerably longer before giving up.
 */
export function liveSource(): RpcTransactionSource {
  return new RpcTransactionSource({
    endpoint: ENDPOINT,
    maxRetries: 6,
    retryBaseDelayMs: 600,
  });
}
