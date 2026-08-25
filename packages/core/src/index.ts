/**
 * PayLatch: Solana settlement and reconciliation.
 *
 * The durable SQLite store is published separately as `@paylatch/core/sqlite`
 * so that importing the engine does not pull in a native module.
 */

export { PayLatch } from './engine.js';
export type {
  PayLatchOptions,
  ReconcileOptions,
  ReconcilePendingEntry,
  ReconcileReport,
  ReconcileSettledEntry,
  VerifyPaymentInput,
} from './engine.js';

export { verifyTransaction, settlementStateForCode, CODE_PRECEDENCE } from './verify.js';
export type { DuplicateState, VerifyTransactionInput } from './verify.js';

export {
  extractCredits,
  extractNativeCredits,
  extractTokenCredits,
  selectRecipientCredits,
  sumCreditsForMint,
} from './solana/credits.js';
export {
  COMMITMENT_LEVELS,
  COMMITMENT_RANK,
  MINIMUM_VERIFIABLE_COMMITMENT,
  isCommitmentLevel,
  satisfiesCommitment,
} from './solana/commitment.js';
export { RpcTransactionSource } from './solana/rpc-source.js';
export type { RpcTransactionSourceOptions } from './solana/rpc-source.js';
export { FixtureTransactionSource } from './solana/fixture-source.js';
export type { FixtureEntry } from './solana/fixture-source.js';
export {
  normalizeJsonValue,
  parseRawTransaction,
  parseSignatureRef,
  parseSignatureStatus,
} from './solana/parse.js';
export { candidateDiscoveryAddresses } from './solana/discovery.js';

export type {
  RawSignatureStatus,
  RawTokenBalance,
  RawTransaction,
  RawTransactionMeta,
  SignatureRef,
  SignaturesForAddressOptions,
  TransactionLookup,
  TransactionSource,
} from './solana/types.js';

export type {
  ListPaymentsFilter,
  PaymentStore,
  SettleInput,
  SettleOutcome,
  SettlementRecord,
  TrackingUpdate,
} from './store/types.js';

export {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  NATIVE_SOL_MINT,
  SOL_DECIMALS,
  SYSTEM_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESSES,
  WRAPPED_SOL_MINT,
  isNativeSolMint,
} from './constants.js';

export { formatBaseUnits, toBaseUnits } from './amount.js';
export { bigintReplacer, toJson, toJsonSafe } from './json.js';

export {
  DuplicatePaymentIdError,
  InvalidInputError,
  PayLatchError,
  PaymentNotFoundError,
  RpcError,
  UnsupportedOperationError,
} from './errors.js';

export { MemoryPaymentStore } from './store/memory.js';

export { CHECK_ORDER } from './types.js';
export type {
  AttemptRecord,
  Check,
  CheckName,
  CheckStatus,
  CommitmentLevel,
  CreditMatch,
  ExpectPaymentInput,
  ExpectedSummary,
  ObservedCredit,
  ObservedTransaction,
  PaymentChecks,
  PaymentRecord,
  PaymentStatus,
  SettlementEvent,
  SettlementOutcome,
  SettlementResult,
  SettlementState,
  VerificationCode,
  VerificationResult,
} from './types.js';
