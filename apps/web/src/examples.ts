/**
 * Preloaded examples.
 *
 * A visitor who has never used PayLatch has no Solana signature to hand. The
 * page ships with real devnet transactions so the first click produces a real
 * verdict, including the rejections, which is the part worth seeing.
 */
export interface DemoExample {
  readonly id: string;
  readonly label: string;
  readonly blurb: string;
  readonly expectedCode: string;
  readonly recipient: string;
  readonly mint: string;
  readonly amount: string;
  readonly signature: string;
  readonly commitment: 'confirmed' | 'finalized';
}

const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const GOOD_SIGNATURE =
  '5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto';
const GOOD_RECIPIENT = 'AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ';
const FAILED_SIGNATURE =
  'CJZvBjG5hCSAE7swtgwgJgWH6JoMn9duTTa3DA563r7A6KZjx3QVYqvTXJMjJUcBJcXtgyttj47GJ5tXCRkTeFj';

export const EXAMPLES: readonly DemoExample[] = [
  {
    id: 'valid',
    label: 'Valid payment',
    blurb: 'A real finalized devnet transfer of 10 USDC. Everything matches.',
    expectedCode: 'VALID_PAYMENT',
    recipient: GOOD_RECIPIENT,
    mint: USDC_DEVNET,
    amount: '10000000',
    signature: GOOD_SIGNATURE,
    commitment: 'finalized',
  },
  {
    id: 'failed',
    label: 'Failed transaction',
    blurb:
      'This transaction FAILED on chain, yet still contains a fully parsed spl-token transfer in its inner instructions. Parsing instructions would ship the order.',
    expectedCode: 'TRANSACTION_FAILED',
    recipient: GOOD_RECIPIENT,
    mint: USDC_DEVNET,
    amount: '10000000',
    signature: FAILED_SIGNATURE,
    commitment: 'finalized',
  },
  {
    id: 'amount',
    label: 'Wrong amount',
    blurb: 'The same real transfer, but the order expects one extra base unit.',
    expectedCode: 'WRONG_AMOUNT',
    recipient: GOOD_RECIPIENT,
    mint: USDC_DEVNET,
    amount: '10000001',
    signature: GOOD_SIGNATURE,
    commitment: 'finalized',
  },
  {
    id: 'mint',
    label: 'Wrong mint',
    blurb:
      'The recipient really was credited — in USDC, not the wrapped SOL this order expects. Symbols cannot be trusted; only the mint address can.',
    expectedCode: 'WRONG_MINT',
    recipient: GOOD_RECIPIENT,
    mint: 'So11111111111111111111111111111111111111112',
    amount: '10000000',
    signature: GOOD_SIGNATURE,
    commitment: 'finalized',
  },
  {
    id: 'recipient',
    label: 'Wrong recipient',
    blurb: 'A real, successful transfer — to somebody else.',
    expectedCode: 'WRONG_RECIPIENT',
    recipient: '5xC59yHe4mEyJrwVx96enqVs6mZTQd2UpX9iLLTHDkpm',
    mint: USDC_DEVNET,
    amount: '10000000',
    signature: GOOD_SIGNATURE,
    commitment: 'finalized',
  },
  {
    id: 'notfound',
    label: 'Never submitted',
    blurb: 'A well-formed signature that has never existed on chain.',
    expectedCode: 'NOT_FOUND',
    recipient: GOOD_RECIPIENT,
    mint: USDC_DEVNET,
    amount: '10000000',
    signature:
      '41watKr619PW4ghmoto2Lt4Z1wq1BRzPA1wjy25UU9fnbX3sfpGpWG2pGcs3ygL57bceLhVgnGUTCAVFPjMX7tsX',
    commitment: 'finalized',
  },
];
