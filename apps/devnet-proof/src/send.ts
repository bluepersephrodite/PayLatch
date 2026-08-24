import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
  type createSolanaRpc,
} from '@solana/kit';
import {
  RpcTransactionSource,
  satisfiesCommitment,
  type CommitmentLevel,
  type TransactionLookup,
} from '@paylatch/core';

type SolanaRpc = ReturnType<typeof createSolanaRpc>;

/**
 * Build, sign and submit a transaction, then wait for a commitment level.
 *
 * Confirmation is done by polling signature status rather than over a
 * websocket, so the proof script needs only an HTTP endpoint.
 */
export async function sendTransaction(
  rpc: SolanaRpc,
  payer: KeyPairSigner,
  instructions: readonly Instruction[],
): Promise<string> {
  const { value: latestBlockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (draft) => setTransactionMessageFeePayerSigner(payer, draft),
    (draft) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, draft),
    (draft) => appendTransactionMessageInstructions(instructions, draft),
  );

  // Signers referenced by the instructions (a new mint account, for example)
  // are collected automatically from the message.
  const signed = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(signed);

  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), {
      encoding: 'base64',
      preflightCommitment: 'confirmed',
    })
    .send();

  return signature;
}

export interface WaitOptions {
  readonly commitment: CommitmentLevel;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

/** Poll until a signature reaches the requested commitment, or fail loudly. */
export async function waitForCommitment(
  source: RpcTransactionSource,
  signature: string,
  options: WaitOptions,
): Promise<TransactionLookup> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const pollIntervalMs = options.pollIntervalMs ?? 1_500;
  const deadline = Date.now() + timeoutMs;

  let lookup: TransactionLookup = { status: null, transaction: null };
  while (Date.now() < deadline) {
    lookup = await source.lookupTransaction(signature);
    const err = lookup.transaction?.meta.err ?? lookup.status?.err ?? null;
    if (err !== null && err !== undefined) {
      throw new Error(`Transaction ${signature} failed on chain: ${JSON.stringify(err)}`);
    }
    if (satisfiesCommitment(lookup.status?.confirmationStatus ?? null, options.commitment)) {
      return lookup;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${signature} to reach "${options.commitment}" ` +
      `(last seen: ${lookup.status?.confirmationStatus ?? 'unknown'}).`,
  );
}

export async function getLamports(rpc: SolanaRpc, address: Parameters<SolanaRpc['getBalance']>[0]): Promise<bigint> {
  const { value } = await rpc.getBalance(address).send();
  return value;
}
