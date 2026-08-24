import { findAssociatedTokenPda } from '@solana-program/token';
import { address } from '@solana/kit';

import { TOKEN_2022_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS, isNativeSolMint } from '../constants.js';
import type { PaymentRecord } from '../types.js';

/**
 * Addresses whose transaction history could contain the payment.
 *
 * Ranked by how precisely they identify the payment:
 *
 *  1. A `reference` key, if the payment registered one. This is the Solana Pay
 *     convention: the payer includes an otherwise unused pubkey as a read-only
 *     account on the transfer instruction, so the address has exactly one
 *     transaction and discovery is unambiguous.
 *  2. The recipient's associated token account for the expected mint. Derived
 *     for both the SPL Token and Token-2022 programs because the mint's owning
 *     program is not known without an extra account fetch.
 *  3. The registered recipient address itself, which covers native SOL and the
 *     case where the caller registered an explicit token account.
 */
export async function candidateDiscoveryAddresses(payment: PaymentRecord): Promise<string[]> {
  if (payment.reference !== null) return [payment.reference];

  const addresses: string[] = [];
  if (!isNativeSolMint(payment.mint)) {
    for (const tokenProgram of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS]) {
      try {
        const [ata] = await findAssociatedTokenPda({
          owner: address(payment.recipient),
          mint: address(payment.mint),
          tokenProgram: address(tokenProgram),
        });
        addresses.push(ata);
      } catch {
        // A recipient that is itself a token account is not a valid ATA owner
        // for derivation purposes; fall through to scanning it directly.
      }
    }
  }
  addresses.push(payment.recipient);

  return [...new Set(addresses)];
}
