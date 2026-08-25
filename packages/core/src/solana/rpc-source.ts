import { address as toAddress, createSolanaRpc, signature as toSignature } from '@solana/kit';

import { RpcError } from '../errors.js';
import { parseRawTransaction, parseSignatureRef, parseSignatureStatus } from './parse.js';
import type {
  RawSignatureStatus,
  SignatureRef,
  SignaturesForAddressOptions,
  TransactionLookup,
  TransactionSource,
} from './types.js';

type SolanaRpc = ReturnType<typeof createSolanaRpc>;

export interface RpcTransactionSourceOptions {
  /** HTTP RPC endpoint, e.g. `https://api.devnet.solana.com`. */
  readonly endpoint?: string;
  /** Pre-built `@solana/kit` RPC client. Takes precedence over `endpoint`. */
  readonly rpc?: SolanaRpc;
  /** Retries for rate limiting and transient server errors. Default 3. */
  readonly maxRetries?: number;
  /** Base delay for exponential backoff, in milliseconds. Default 250. */
  readonly retryBaseDelayMs?: number;
}

/**
 * Reads the Solana ledger through `@solana/kit`.
 *
 * A signature lookup issues two independent queries because they answer two
 * different questions:
 *
 *  - `getSignatureStatuses` answers "how confirmed is this?" and is the only
 *    call that reports commitment. It is issued with `searchTransactionHistory`
 *    so signatures older than the status cache are still found.
 *  - `getTransaction` answers "what did it actually do?" and is served only at
 *    `confirmed` or `finalized`.
 *
 * Fetching the transaction at `confirmed` and reading finality separately is
 * what lets PayLatch distinguish "not yet confirmed enough" from "does not
 * exist", instead of collapsing both into a null response.
 */
export class RpcTransactionSource implements TransactionSource {
  readonly #rpc: SolanaRpc;
  readonly #maxRetries: number;
  readonly #retryBaseDelayMs: number;

  constructor(options: RpcTransactionSourceOptions = {}) {
    if (options.rpc !== undefined) {
      this.#rpc = options.rpc;
    } else {
      const endpoint = options.endpoint ?? envRpcUrl();
      if (endpoint === undefined || endpoint.trim() === '') {
        throw new RpcError(
          'No Solana RPC endpoint configured. Pass { endpoint } or set SOLANA_RPC_URL.',
        );
      }
      this.#rpc = createSolanaRpc(endpoint);
    }
    this.#maxRetries = options.maxRetries ?? 3;
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
  }

  async lookupTransaction(signatureValue: string): Promise<TransactionLookup> {
    const signature = toSignature(signatureValue);

    const [statusResponse, transactionResponse] = await Promise.all([
      this.#call('getSignatureStatuses', () =>
        this.#rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send(),
      ),
      this.#call('getTransaction', () =>
        this.#rpc
          .getTransaction(signature, {
            encoding: 'jsonParsed',
            maxSupportedTransactionVersion: 0,
            commitment: 'confirmed',
          })
          .send(),
      ),
    ]);

    const transaction = parseRawTransaction(transactionResponse, signatureValue);
    let status: RawSignatureStatus | null = parseSignatureStatus(statusResponse.value[0]);

    // Some providers drop older signatures from the status index while still
    // serving them from the ledger. When the transaction is retrievable but has
    // no status, derive finality by asking for it at `finalized`.
    if (status === null && transaction !== null) {
      status = await this.#deriveStatusFromLedger(
        signatureValue,
        transaction.slot,
        transaction.meta.err,
      );
    }

    return { status, transaction };
  }

  async getSignaturesForAddress(
    addressValue: string,
    options: SignaturesForAddressOptions = {},
  ): Promise<readonly SignatureRef[]> {
    const params: {
      limit?: number;
      before?: ReturnType<typeof toSignature>;
      until?: ReturnType<typeof toSignature>;
    } = {};
    if (options.limit !== undefined) params.limit = options.limit;
    if (options.before !== undefined) params.before = toSignature(options.before);
    if (options.until !== undefined) params.until = toSignature(options.until);

    const response = await this.#call('getSignaturesForAddress', () =>
      this.#rpc.getSignaturesForAddress(toAddress(addressValue), params).send(),
    );
    return response.map(parseSignatureRef);
  }

  async #deriveStatusFromLedger(
    signatureValue: string,
    slot: string,
    err: unknown,
  ): Promise<RawSignatureStatus> {
    const finalized = await this.#call('getTransaction(finalized)', () =>
      this.#rpc
        .getTransaction(toSignature(signatureValue), {
          encoding: 'jsonParsed',
          maxSupportedTransactionVersion: 0,
          commitment: 'finalized',
        })
        .send(),
    ).catch(() => null);

    return {
      slot,
      confirmations: finalized === null ? 0 : null,
      err: err ?? null,
      confirmationStatus: finalized === null ? 'confirmed' : 'finalized',
    };
  }

  /**
   * Issue one RPC call, retrying rate limits and transient server errors.
   *
   * Public RPC endpoints return 429 under quite modest load, and a settlement
   * layer that reports NOT_FOUND because it was throttled would be dangerous:
   * the caller cannot distinguish "no such payment" from "we could not look".
   * Retryable failures are therefore retried, and an exhausted retry budget
   * raises an error rather than degrading into a verification result.
   */
  async #call<T>(operation: string, run: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        lastError = error;
        if (attempt === this.#maxRetries || !isRetryable(error)) break;
        const backoff = this.#retryBaseDelayMs * 2 ** attempt + Math.floor(Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
    throw new RpcError(`${operation} failed: ${describe(lastError)}`, { cause: lastError });
  }
}

/**
 * Read the default endpoint from the environment, when there is one.
 *
 * PayLatch also runs in a browser, where `process` is not defined. Touching it
 * unguarded would throw a ReferenceError instead of the clear configuration
 * error this class raises.
 */
function envRpcUrl(): string | undefined {
  if (typeof process === 'undefined') return undefined;
  return process.env?.['SOLANA_RPC_URL'];
}

/** Rate limits, gateway errors and network faults are worth another attempt. */
function isRetryable(error: unknown): boolean {
  const statusCode = extractStatusCode(error);
  if (statusCode !== null) return statusCode === 429 || statusCode >= 500;
  const message = describe(error).toLowerCase();
  return (
    message.includes('too many requests') ||
    message.includes('fetch failed') ||
    message.includes('socket') ||
    message.includes('econnreset') ||
    message.includes('etimedout') ||
    message.includes('timeout')
  );
}

function extractStatusCode(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const context = (error as { context?: unknown }).context;
  if (typeof context !== 'object' || context === null) return null;
  const statusCode = (context as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' ? statusCode : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
