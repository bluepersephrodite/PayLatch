/** Base class for all errors thrown by PayLatch. */
export class PayLatchError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Invalid caller input: malformed address, non-integer amount, bad signature. */
export class InvalidInputError extends PayLatchError {
  constructor(message: string) {
    super('INVALID_INPUT', message);
  }
}

/** An operation referenced a payment ID that does not exist in the store. */
export class PaymentNotFoundError extends PayLatchError {
  constructor(paymentId: string) {
    super('PAYMENT_NOT_FOUND', `No expected payment registered with id "${paymentId}"`);
  }
}

/** `expectPayment()` was called with an ID that is already registered. */
export class DuplicatePaymentIdError extends PayLatchError {
  constructor(paymentId: string) {
    super('DUPLICATE_PAYMENT_ID', `An expected payment with id "${paymentId}" already exists`);
  }
}

/** The RPC node could not be reached or returned an unusable response. */
export class RpcError extends PayLatchError {
  constructor(message: string, options?: ErrorOptions) {
    super('RPC_ERROR', message, options);
  }
}

/** A capability was requested from a source that does not implement it. */
export class UnsupportedOperationError extends PayLatchError {
  constructor(message: string) {
    super('UNSUPPORTED_OPERATION', message);
  }
}
