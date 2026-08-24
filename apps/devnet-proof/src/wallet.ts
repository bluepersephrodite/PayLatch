import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { createKeyPairSignerFromBytes, type KeyPairSigner } from '@solana/kit';

/**
 * Keypair handling for the devnet proof.
 *
 * This package is the only part of PayLatch that touches a private key. The
 * settlement engine in `@paylatch/core` is read-only with respect to Solana and
 * has no signing capability at all.
 *
 * Keys are written in the same 64-byte JSON array format the Solana CLI uses,
 * so an existing `~/.config/solana/id.json` can be used directly.
 */

export const DEFAULT_KEYPAIR_PATH = '.devnet/payer.json';

export function keypairPath(): string {
  return resolve(process.env['PAYLATCH_PAYER_KEYPAIR'] ?? DEFAULT_KEYPAIR_PATH);
}

/**
 * Create a new ed25519 keypair as 64 raw bytes: 32-byte seed then 32-byte
 * public key. Node exports DER, and for ed25519 the raw key is the final 32
 * bytes of each structure.
 */
export function generateKeypairBytes(): Uint8Array {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const publicBytes = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(publicBytes, 32);
  return bytes;
}

export function saveKeypair(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(Array.from(bytes)), { mode: 0o600 });
}

export function loadKeypairBytes(path: string): Uint8Array {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length !== 64) {
    throw new Error(
      `${path} is not a Solana keypair file (expected a JSON array of 64 numbers, got ${
        Array.isArray(parsed) ? `${parsed.length} entries` : typeof parsed
      }).`,
    );
  }
  return Uint8Array.from(parsed as number[]);
}

export async function loadSigner(path: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(loadKeypairBytes(path));
}

export async function signerFromBytes(bytes: Uint8Array): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(bytes);
}
