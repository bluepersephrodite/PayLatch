import { RpcError } from '../errors.js';
import { isCommitmentLevel } from './commitment.js';
import type {
  RawSignatureStatus,
  RawTokenBalance,
  RawTransaction,
  SignatureRef,
} from './types.js';

/**
 * Runtime validation of Solana RPC responses.
 *
 * RPC responses come from an untrusted, versioned, provider-specific boundary.
 * Everything is validated at runtime and converted into the plain wire shapes
 * in `./types.ts` so that verification never touches a value it has not
 * checked. Any 64-bit integer is carried as a decimal string; nothing is ever
 * routed through a JavaScript number.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep-convert a decoded RPC value into plain JSON.
 *
 * Transaction errors arrive with 64-bit fields decoded as `bigint`, e.g.
 * `{ InstructionError: [0n, { Custom: 1n }] }`. Those values are stored,
 * logged and returned to callers, so they must survive `JSON.stringify`.
 * Bigints that fit a safe integer become numbers, which reproduces the
 * canonical Solana error shape; anything larger becomes a decimal string
 * rather than losing precision.
 */
export function normalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (Array.isArray(value)) return value.map(normalizeJsonValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = normalizeJsonValue(entry);
    return out;
  }
  return value;
}

/** Accept bigint, integer number or numeric string; return a decimal string. */
function u64(value: unknown, path: string): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RpcError(`${path} is not a safe integer: ${value}`);
    }
    return BigInt(value).toString();
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  throw new RpcError(`${path} is not a u64: ${JSON.stringify(value) ?? 'undefined'}`);
}

function optionalU64(value: unknown, path: string): string | null {
  return value === null || value === undefined ? null : u64(value, path);
}

function u64Array(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new RpcError(`${path} is not an array`);
  return value.map((entry, index) => u64(entry, `${path}[${index}]`));
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new RpcError(`${path} is not a string`);
  return value;
}

function parseTokenBalances(value: unknown, path: string): RawTokenBalance[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new RpcError(`${path} is not an array`);
  return value.map((entry, index) => {
    const where = `${path}[${index}]`;
    if (!isRecord(entry)) throw new RpcError(`${where} is not an object`);
    const ui = entry['uiTokenAmount'];
    if (!isRecord(ui)) throw new RpcError(`${where}.uiTokenAmount is not an object`);
    const decimals = ui['decimals'];
    if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0) {
      throw new RpcError(`${where}.uiTokenAmount.decimals is not a non-negative integer`);
    }
    const accountIndex = entry['accountIndex'];
    if (typeof accountIndex !== 'number' || !Number.isInteger(accountIndex) || accountIndex < 0) {
      throw new RpcError(`${where}.accountIndex is not a non-negative integer`);
    }
    const owner = entry['owner'];
    const programId = entry['programId'];
    return {
      accountIndex,
      mint: str(entry['mint'], `${where}.mint`),
      owner: typeof owner === 'string' ? owner : null,
      programId: typeof programId === 'string' ? programId : null,
      uiTokenAmount: {
        // The RPC always renders base-unit amounts as a decimal string.
        amount: u64(ui['amount'], `${where}.uiTokenAmount.amount`),
        decimals,
      },
    };
  });
}

/**
 * Collect account keys in index order.
 *
 * `jsonParsed` encoding returns objects and already appends addresses resolved
 * from address lookup tables. Plain `json` encoding returns base58 strings and
 * keeps loaded addresses in `meta.loadedAddresses`, which must be appended
 * writable-first to reproduce the index space that `accountIndex` refers to.
 */
function parseAccountKeys(message: Record<string, unknown>, meta: Record<string, unknown>): string[] {
  const raw = message['accountKeys'];
  if (!Array.isArray(raw)) throw new RpcError('transaction.message.accountKeys is not an array');

  let keys: string[];
  let alreadyIncludesLoaded = false;
  if (raw.length > 0 && isRecord(raw[0])) {
    alreadyIncludesLoaded = true;
    keys = raw.map((entry, index) => {
      if (!isRecord(entry)) throw new RpcError(`accountKeys[${index}] is not an object`);
      return str(entry['pubkey'], `accountKeys[${index}].pubkey`);
    });
  } else {
    keys = raw.map((entry, index) => str(entry, `accountKeys[${index}]`));
  }

  if (!alreadyIncludesLoaded) {
    const loaded = meta['loadedAddresses'];
    if (isRecord(loaded)) {
      const writable = loaded['writable'];
      const readonly = loaded['readonly'];
      if (Array.isArray(writable)) {
        keys.push(...writable.map((k, i) => str(k, `loadedAddresses.writable[${i}]`)));
      }
      if (Array.isArray(readonly)) {
        keys.push(...readonly.map((k, i) => str(k, `loadedAddresses.readonly[${i}]`)));
      }
    }
  }
  return keys;
}

/** Convert a `getTransaction` response into the wire shape. Returns null for a null response. */
export function parseRawTransaction(value: unknown, signature: string): RawTransaction | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new RpcError('getTransaction response is not an object');

  const meta = value['meta'];
  if (!isRecord(meta)) {
    throw new RpcError(
      `getTransaction returned no meta for ${signature}; execution result cannot be determined.`,
    );
  }
  const transaction = value['transaction'];
  if (!isRecord(transaction)) throw new RpcError('getTransaction response has no transaction');
  const message = transaction['message'];
  if (!isRecord(message)) throw new RpcError('transaction has no message');

  return {
    signature,
    slot: u64(value['slot'], 'slot'),
    blockTime: optionalU64(value['blockTime'], 'blockTime'),
    accountKeys: parseAccountKeys(message, meta),
    meta: {
      err: normalizeJsonValue(meta['err'] ?? null),
      fee: u64(meta['fee'], 'meta.fee'),
      preBalances: u64Array(meta['preBalances'], 'meta.preBalances'),
      postBalances: u64Array(meta['postBalances'], 'meta.postBalances'),
      preTokenBalances: parseTokenBalances(meta['preTokenBalances'], 'meta.preTokenBalances'),
      postTokenBalances: parseTokenBalances(meta['postTokenBalances'], 'meta.postTokenBalances'),
    },
  };
}

/** Convert one entry of `getSignatureStatuses().value` into the wire shape. */
export function parseSignatureStatus(value: unknown): RawSignatureStatus | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new RpcError('signature status is not an object');
  const confirmations = value['confirmations'];
  const confirmationStatus = value['confirmationStatus'];
  return {
    slot: u64(value['slot'], 'status.slot'),
    confirmations:
      confirmations === null || confirmations === undefined ? null : Number(confirmations),
    err: normalizeJsonValue(value['err'] ?? null),
    confirmationStatus: isCommitmentLevel(confirmationStatus) ? confirmationStatus : null,
  };
}

/** Convert one entry of `getSignaturesForAddress` into the wire shape. */
export function parseSignatureRef(value: unknown): SignatureRef {
  if (!isRecord(value)) throw new RpcError('signature entry is not an object');
  return {
    signature: str(value['signature'], 'signature'),
    slot: u64(value['slot'], 'slot'),
    blockTime: optionalU64(value['blockTime'], 'blockTime'),
    err: normalizeJsonValue(value['err'] ?? null),
  };
}
