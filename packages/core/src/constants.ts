/**
 * Well-known Solana program addresses used by PayLatch.
 *
 * These are immutable network constants. They are declared here rather than
 * imported from a client library so that the verification path has no runtime
 * dependency on program clients.
 */

/** SPL Token program. */
export const TOKEN_PROGRAM_ADDRESS = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** SPL Token-2022 program. */
export const TOKEN_2022_PROGRAM_ADDRESS = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** SPL Associated Token Account program. */
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/** System program. */
export const SYSTEM_PROGRAM_ADDRESS = '11111111111111111111111111111111';

/**
 * Sentinel `mint` value meaning "native SOL, not an SPL token".
 *
 * Native SOL has no mint account, so a sentinel is required. The System program
 * address is used because it can never be a valid SPL mint, which makes the
 * sentinel unambiguous and impossible to collide with a real token.
 *
 * Note this is NOT wrapped SOL. Wrapped SOL is a real SPL mint
 * (`So111...112`) and must be expressed with that mint address instead.
 */
export const NATIVE_SOL_MINT = SYSTEM_PROGRAM_ADDRESS;

/** Wrapped SOL SPL mint. Provided so callers do not confuse it with native SOL. */
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Decimals for native SOL (lamports). */
export const SOL_DECIMALS = 9;

/** Token programs whose balances appear in `pre/postTokenBalances`. */
export const TOKEN_PROGRAM_ADDRESSES: readonly string[] = [
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
];

export function isNativeSolMint(mint: string): boolean {
  return mint === NATIVE_SOL_MINT;
}
