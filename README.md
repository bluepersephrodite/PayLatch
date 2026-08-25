# PayLatch

Solana settlement and reconciliation for applications that turn an onchain payment into a business action.

PayLatch answers one question, deterministically and exactly once:

> **A customer says they paid. Is it safe to ship the order?**

It is a TypeScript library plus a demo CLI. It uses the Solana ledger as the settlement source of truth and does not deploy an onchain program.

---

## The production failure this addresses

A backend that fulfils orders on payment has to bridge two systems with different failure modes. The naive implementation looks like this:

```ts
// Do not do this.
const tx = await connection.getTransaction(signature);
if (tx) await fulfilOrder(orderId);
```

Every line of that is a production incident waiting to happen.

### Seeing a transaction is not proof of payment

**A failed transaction is still on the ledger, and still contains a transfer instruction.**

This is a real devnet transaction:

```
CJZvBjG5hCSAE7swtgwgJgWH6JoMn9duTTa3DA563r7A6KZjx3QVYqvTXJMjJUcBJcXtgyttj47GJ5tXCRkTeFj
```

`getTransaction` returns it. It has `innerInstructions` containing a perfectly well-formed parsed `spl-token` transfer, complete with `source`, `destination`, `mint` and `amount`. A backend that parses instructions to decide whether it was paid would fulfil the order.

It moved nothing. `meta.err` is `{"InstructionError":[0,{"Custom":1}]}`, the runtime rolled every balance change back, and the recipient's net credit is zero. PayLatch returns `TRANSACTION_FAILED`. This transaction is captured in `packages/core/test/fixtures/spl-transfer-failed.json` and asserted in the test suite.

### The other five ways this breaks

| Failure | What actually happens |
|---|---|
| **Wrong recipient** | The transaction succeeded and moved the right token — to someone else. Instruction parsing gives you a *token account*, not the wallet that owns it. |
| **Wrong mint** | The unchecked SPL `transfer` instruction does not carry the mint. An attacker pays 10 units of a worthless token they minted themselves. A backend keyed on the symbol `"USDC"` cannot tell. |
| **Wrong amount** | A partial payment, or an amount read through a float and rounded. |
| **Insufficient finality** | The transaction is visible at `processed` or `confirmed` commitment and later gets dropped or rolled back. The goods have shipped. |
| **Duplicate fulfilment** | A retried webhook, a double-clicked button, or two workers consuming the same queue message all present the same signature. Without a durable latch, the order ships twice. |

Note that the last one is not a Solana problem at all. It is a distributed systems problem, and it is the one most likely to survive into production unnoticed, because it only manifests under retry or concurrency.

### What PayLatch does instead

```
Application registers expected payment
        |
Customer pays on Solana
        |
PayLatch reads the actual transaction
        |
  recipient  -  exact mint  -  exact amount
  execution result  -  commitment level
  signature not already consumed
        |
  SETTLED / REJECTED / PENDING
        |
  safeToFulfill: true | false
```

`safeToFulfill: true` is returned by **exactly one call** in the lifetime of a payment. That is the guarantee the whole design is built around.

---

## How verification works

PayLatch does not parse transfer instructions to decide what was paid. It differences the balances the validator itself recorded before and after execution:

```
credit = postTokenBalances[account] - preTokenBalances[account]
```

Instruction parsing is not sufficient, for reasons that are all routine in practice:

- the unchecked SPL `transfer` instruction **does not include the mint**, so the mint must be resolved out of band and can be chosen by whoever controls the token account;
- a transfer can occur inside a **CPI**, appearing only in the inner instructions of an arbitrary program;
- a **failed** transaction still contains well-formed transfer instructions (see above);
- multiple transfers, token-program fees and Token-2022 transfer hooks all change the amount that actually lands.

Balance deltas are the validator's own record of net effect and are immune to all of it. They are also what a recipient can actually spend.

Two independent RPC calls answer two different questions:

| Call | Question | Why it is needed |
|---|---|---|
| `getSignatureStatuses` (with `searchTransactionHistory`) | *How confirmed is this?* | The only call that reports commitment. |
| `getTransaction` (at `confirmed`) | *What did it actually do?* | Only served at `confirmed` or `finalized`. |

Keeping them separate is what lets PayLatch distinguish **"not yet confirmed enough"** from **"does not exist"**, instead of collapsing both into a null response and treating an unpaid order like a pending one.

---

## Architecture

```
packages/core          @paylatch/core        the reusable engine; no signing, no private keys
  src/types.ts           domain types, status codes, result shapes
  src/verify.ts          pure verification: (expectation, ledger data) -> result
  src/engine.ts          PayLatch: expectPayment / verifyPayment / settlePayment / reconcile
  src/amount.ts          integer base-unit arithmetic
  src/solana/
    types.ts             wire-shaped ledger data + the TransactionSource interface
    credits.ts           balance-delta credit extraction
    parse.ts             runtime validation of RPC responses
    rpc-source.ts        @solana/kit adapter, with retry/backoff
    fixture-source.ts    captured-data source, for deterministic tests
    commitment.ts        commitment ranking
    discovery.ts         addresses to scan when finding a payment
  src/store/
    types.ts             PaymentStore interface; the atomic settle contract
    memory.ts            in-memory store; no native dependency, runs in a browser
    sqlite.ts            durable SQLite store  (@paylatch/core/sqlite)

apps/cli               @paylatch/cli         developer-facing demo
apps/web               @paylatch/web         hosted verifier, fully client-side
apps/devnet-proof      @paylatch/devnet-proof  originates real devnet transactions
```

Three boundaries carry most of the design weight:

1. **`TransactionSource`** — the engine never sees an RPC client, only normalized ledger data. Swapping providers, or replaying captured transactions in a test, changes nothing about the settlement rules.
2. **`PaymentStore`** — durability is an interface. SQLite ships; Postgres is a drop-in.
3. **`verifyTransaction()` is pure** — no I/O, no clock of its own, no mutation. Every settlement rule is exhaustively testable against real captured transactions.

**`@paylatch/core` has no signing capability and never handles a private key.** Key handling lives only in `apps/devnet-proof`, which exists to generate test transactions.

---

## Installation

Requires Node.js 20.11+ (developed on 24.x).

```bash
git clone <repo> && cd paylatch
npm install
npm run build
```

Configuration is via environment variables; copy `.env.example` to `.env`.

| Variable | Purpose | Default |
|---|---|---|
| `SOLANA_RPC_URL` | RPC endpoint used for all verification | `https://api.devnet.solana.com` |
| `PAYLATCH_DB` | SQLite file for the CLI's durable store | `paylatch.db` |
| `PAYLATCH_PAYER_KEYPAIR` | devnet-proof payer key (never read by core) | `.devnet/payer.json` |

---

## API

```ts
import { PayLatch, RpcTransactionSource } from '@paylatch/core';
import { SqlitePaymentStore } from '@paylatch/core/sqlite';

const latch = new PayLatch({
  store: new SqlitePaymentStore('paylatch.db'),
  source: new RpcTransactionSource({ endpoint: process.env.SOLANA_RPC_URL }),
});
```

### Register what a valid payment looks like

```ts
const payment = await latch.expectPayment({
  id: 'order-1043',                    // your order ID; unique per store
  recipient: 'AoWiSGLZ...dYUZ',        // wallet address, or an explicit token account
  mint: '4zMMC9sr...DncDU',            // the exact mint. Never a symbol.
  amount: 10_000_000n,                 // base units. 10 USDC at 6 decimals.
  requiredCommitment: 'finalized',     // default
  reference: referenceKey,             // optional; enables reliable discovery
  expiresAt: new Date(Date.now() + 30 * 60_000),
});
```

Amounts are always integer base units, as `bigint`, an integer `number`, or a decimal string. A fractional amount is rejected rather than silently truncated.

### Check a signature, without changing anything

```ts
const result = await latch.verifyPayment({ paymentId: 'order-1043', signature });

result.code;            // 'VALID_PAYMENT' | 'WRONG_AMOUNT' | ...
result.safeToFulfill;   // advisory preview only
result.checks.mint;     // { status: 'PASS', detail: 'Recipient was credited in ...' }
result.observed;        // what was actually seen on chain
```

### Settle, and fulfil exactly once

```ts
const settlement = await latch.settlePayment({ paymentId: 'order-1043', signature });

if (settlement.safeToFulfill) {
  await shipOrder('order-1043');       // runs at most once, ever
}
```

> **`verifyPayment` is a preview. `settlePayment` is the authorization.**
> `verifyPayment` never changes settlement state, so its `safeToFulfill` only means "this would settle if attempted now". Only `settlePayment` acquires the latch, and only the single call that acquires it returns `safeToFulfill: true`. Gate fulfilment on `settlePayment`.

### Recover after an outage

```ts
await latch.attachSignature('order-1043', signature);   // before you verify
const report = await latch.reconcile({ discover: true });
```

### Consume settlement events

```ts
for (const event of await latch.listEvents({ undeliveredOnly: true })) {
  await deliverWebhook(event);
  await latch.markEventDelivered(event.id);
}
```

### Runnable example

`examples/settle-order.ts` runs the whole flow against a real devnet transaction and asserts that a genuine payment authorizes fulfilment exactly once:

```bash
npx tsx examples/settle-order.ts
```

```
1. Registered order-1043: expecting 10000000 base units of 4zMMC9sr...DncDU
2. verifyPayment  -> VALID_PAYMENT (preview only)
     recipient PASS, mint PASS, amount PASS, finality PASS
3. settlePayment  -> APPLIED, safeToFulfill=true
  >> shipping order-1043 (shipment #1)
4. Replayed 5 more times -> total shipments: 1
5. Reusing the signature for order-1044 -> SIGNATURE_ALREADY_USED (DUPLICATE)
6. Settlement events: 1

OK: a genuine payment authorized fulfilment exactly once.
```

### A note on `bigint`

Results carry token amounts as `bigint`, because u64 base units exceed `Number.MAX_SAFE_INTEGER`. `JSON.stringify` throws on `bigint`, so use the exported helper:

```ts
import { toJson } from '@paylatch/core';
toJson(result);        // amounts render as decimal strings
```

---

## Verification behaviour

Every result carries the full check matrix, and one code chosen from it by a fixed precedence.

| Check | Passes when |
|---|---|
| `transactionFound` | The RPC node has a record of the signature |
| `transactionSucceeded` | `meta.err` is null |
| `recipient` | The expected address received a net credit, as token-account owner or as the token account itself |
| `mint` | That credit is in the expected mint |
| `amount` | The credit total equals the expected base units, exactly |
| `reference` | The registered reference key appears among the transaction's accounts (skipped if none) |
| `finality` | Observed commitment is at least the required commitment |
| `duplicate` | The signature has not already settled a payment |

### Codes

| Code | Meaning | `settlementState` |
|---|---|---|
| `VALID_PAYMENT` | Every check passed | `SETTLED` |
| `NOT_FOUND` | No record of the signature | `PENDING` |
| `NOT_CONFIRMED` | Correct, but below the required commitment | `PENDING` |
| `TRANSACTION_FAILED` | Executed with an error | `REJECTED` |
| `WRONG_RECIPIENT` | The expected address received nothing | `REJECTED` |
| `WRONG_MINT` | Credited, but in a different token | `REJECTED` |
| `WRONG_AMOUNT` | Right token, wrong quantity | `REJECTED` |
| `REFERENCE_MISMATCH` | Required reference key absent | `REJECTED` |
| `DUPLICATE` | Signature already consumed | `REJECTED` |
| `PAYMENT_NOT_PENDING` | The order is expired or canceled | `REJECTED` |

Precedence, highest first:

```
PAYMENT_NOT_PENDING > NOT_FOUND > TRANSACTION_FAILED > WRONG_RECIPIENT
  > WRONG_MINT > WRONG_AMOUNT > REFERENCE_MISMATCH > NOT_CONFIRMED
  > DUPLICATE > VALID_PAYMENT
```

Definite facts rank above liveness: a transaction with the wrong amount reports `WRONG_AMOUNT` even if it is also not yet finalized, because more confirmations will never fix the amount. Conversely, when the transaction failed or is not yet retrievable, the recipient/mint/amount checks report `UNKNOWN` rather than a misleading mismatch.

**An `UNKNOWN` check never yields `VALID_PAYMENT`.** If the ledger has not told PayLatch something, the payment is reported as not yet confirmed rather than assumed good.

### Rules worth knowing

- **`requiredCommitment: 'processed'` is rejected at registration.** A processed-only transaction cannot be retrieved from an RPC node, so its contents cannot be verified at all. A policy that can never be satisfied is a bug, not an option.
- **Amounts must match exactly.** Overpayment is `WRONG_AMOUNT`.
- **Credits are summed per mint** across every token account the recipient owns, so a payment split across two of their accounts is measured correctly.
- **Native SOL** is expressed with the sentinel mint `11111111111111111111111111111111` (the System program, which can never be an SPL mint). The fee payer's own fee is added back before measuring what it received, so a self-transfer nets to zero and cannot satisfy a payment. Wrapped SOL is a normal SPL mint and uses its real address.
- **RPC throttling raises an error**; it never degrades into a verification result. A 429 must not be mistaken for "this payment does not exist".

---

## Settlement state model

The sketch of this system used `SETTLED / REJECTED / PENDING` for both the stored record and the per-attempt decision. Those are different things, and conflating them is wrong: a customer whose first attempt used the wrong amount can still pay correctly with a second transaction, so a failed attempt must not kill the order.

PayLatch separates them.

**Payment lifecycle** (persisted, in `PaymentRecord.status`):

```
PENDING ──settlePayment() accepted──> SETTLED   (terminal)
   ├────── past expiresAt ──────────> EXPIRED   (terminal)
   └────── cancelPayment() ─────────> CANCELED  (terminal)
```

**Attempt decision** (returned per call, in `settlementState`): `SETTLED`, `REJECTED`, or `PENDING` — the tri-state from the flow diagram. `PENDING` means retryable (`NOT_FOUND`, `NOT_CONFIRMED`); `REJECTED` means this signature will never settle this order.

Every attempt is written to an append-only `attempts` table, so the full history of what was checked and why is auditable.

---

## Idempotency

A Solana signature can settle at most one payment, once, forever.

This is enforced by the database, not by application logic:

```sql
CREATE TABLE settlements (
  signature   TEXT PRIMARY KEY,              -- one signature settles at most one payment
  payment_id  TEXT NOT NULL UNIQUE,          -- one payment settles at most once
  ...
);
CREATE TABLE events (
  idempotency_key TEXT NOT NULL UNIQUE,      -- one settlement event per payment
  ...
);
```

`settlePayment` applies four things as one atomic unit inside `BEGIN IMMEDIATE`:

1. a compare-and-swap: `UPDATE payments SET status='SETTLED' WHERE id=? AND status='PENDING'`, requiring `changes === 1`;
2. an insert into `settlements`, reserving the signature globally;
3. an insert into `events`, the fulfilment outbox;
4. the attempt record.

If any step fails the whole transaction rolls back. `BEGIN IMMEDIATE` takes the write lock up front, so two processes racing on the same database file serialize rather than both reading `PENDING`. WAL mode keeps readers unblocked.

The check-then-act race is therefore closed at the storage layer. The in-memory duplicate pre-check exists only to produce a good error message.

### What is proven

| Scenario | Test |
|---|---|
| Same valid payment settled 25 times in a row | exactly 1 `APPLIED`, 1 event, 1 settlement row, 25 recorded attempts |
| 32 concurrent `settlePayment` calls | exactly 1 `safeToFulfill: true` |
| Two engine instances on one database file | exactly 1 winner |
| **4 separate OS processes racing** | exactly 1 winner |
| Same signature offered to a second order | `SIGNATURE_ALREADY_USED`; the second order stays `PENDING` |
| Process restart, then replay | still refused; the signature is still spent |
| A rejected attempt (wrong amount) | does **not** consume the signature; the order remains settleable |

### Designed for webhook delivery

Settlement writes a row to an append-only `events` outbox with a unique `idempotency_key` (`payment.settled:<paymentId>`). Downstream delivery reads from the log rather than from a function's return value, so a crash between "settled" and "webhook sent" is recoverable. `markEventDelivered` records completion. Delivery itself is out of scope for this prototype.

---

## Reconciliation

`reconcile()` re-checks unresolved payments against the ledger. It is the recovery path after a restart, a crash, or a period where the backend could not reach RPC.

Because expected payments are durable, the ledger can be consulted again at any later time and the payment driven to its correct state. For each `PENDING` payment:

1. If past `expiresAt`, mark `EXPIRED` and stop checking it.
2. Gather candidate signatures.
3. Attempt settlement of each candidate until one is accepted.

Candidates come from two places:

**The attached signature.** If the client called `attachSignature()` when the customer submitted, that signature is stored durably and re-checked. This path is fully deterministic.

**Discovery**, when the signature was never received. PayLatch scans transaction history for the addresses a matching payment must have touched, most precise first:

1. **A `reference` key**, if registered. This is the Solana Pay convention: the payer includes an otherwise-unused pubkey as a read-only account on the transfer. That address then has exactly one transaction, making discovery unambiguous. **This is the recommended production configuration.**
2. **The recipient's associated token account**, derived for both the SPL Token and Token-2022 programs.
3. **The recipient address itself**, covering native SOL and explicitly-registered token accounts.

Signatures that landed before the order was created are discarded, as are failed ones.

### Honest limitations of discovery

- Without a `reference`, matching is by recipient + mint + exact amount. **Two identical payments to the same recipient are genuinely ambiguous.** Idempotency prevents one signature settling two orders, but the pairing may not be the intended one. Use a `reference`, or unique amounts.
- `getSignaturesForAddress` returns only the most recent page (default 20 candidates per payment here). A high-volume recipient needs pagination or an indexer. V1 does not paginate.
- Public RPC nodes prune history. A payment older than the node's retention window is not discoverable from that node.

V1 is deliberately not an indexing service.

---

## Hosted verifier

A browser build of the same engine runs at:

**https://bluepersephrodite.github.io/PayLatch/**

Paste a recipient, mint, amount and signature and get the full check matrix back. It ships
with real devnet transactions preloaded, including one that **failed on chain yet still
contains a fully formed `spl-token` transfer** — the case that makes instruction parsing
unsafe.

Verification runs entirely client-side: the browser talks to a public Solana RPC endpoint
directly, so there is no backend to trust and nothing you type leaves your machine. Its
"settle twice" button uses `MemoryPaymentStore`, which is exactly-once within the page but
keeps nothing across a reload; real fulfilment needs `@paylatch/core/sqlite`.

Build it locally with `npm run build:web`, which emits a static bundle to `apps/web/public`.

## Demo CLI

```bash
node apps/cli/dist/main.js help
```

One-shot verification against a real devnet transaction:

```bash
node apps/cli/dist/main.js verify \
  --recipient AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ \
  --mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU \
  --amount 10000000 \
  --signature 5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto
```

```
PAYMENT VERIFIED

  Transaction   FOUND       slot 487537279
  Execution     SUCCESS
  Recipient     MATCH       AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ
  Mint          MATCH       4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
  Amount        MATCH       10000000 (10)
  Finality      FINALIZED   finalized / required finalized
  Duplicate     NO

  SAFE TO FULFILL
```

The same signature against the failed transaction described earlier:

```
PAYMENT NOT SETTLED  [TRANSACTION_FAILED]

  Transaction   FOUND       slot 487536827
  Execution     FAILED      {"InstructionError":[0,{"Custom":1}]}
  Recipient     UNKNOWN     AoWiSGLZrj9RxVxhqByBcVcRjYNzs1jga4tAQ4didYUZ
  Mint          UNKNOWN     4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
  Amount        UNKNOWN     expected 10000000, received 0
  Finality      FINALIZED   finalized / required finalized
  Duplicate     NO

  NOT SAFE TO FULFILL
```

Exit codes: `0` safe to fulfil, `2` not safe, `1` error, `64` usage error.

Stateful, exactly-once flow:

```bash
CLI="node apps/cli/dist/main.js"
$CLI expect --db paylatch.db --id order-1 --recipient <addr> --mint <mint> --amount 10000000
$CLI settle --db paylatch.db --id order-1 --signature <sig>   # APPLIED,        safeToFulfill=true
$CLI settle --db paylatch.db --id order-1 --signature <sig>   # ALREADY_SETTLED, safeToFulfill=false
$CLI events --db paylatch.db                                  # exactly one event
```

Other commands: `attach`, `get`, `list`, `reconcile`. `--json` and `--verbose` work everywhere.

---

## Tests

```bash
npm run typecheck     # tsc --noEmit across all three packages
npm run build         # tsc emit, ESM + .d.ts
npm test              # unit + integration (builds first via pretest)
npm run test:devnet   # live RPC integration against devnet
npm run verify:all    # all of the above
```

`npm test` requires no network. It runs against **real devnet transactions captured into `packages/core/test/fixtures/`** by `scripts/capture-fixtures.ts` — actual RPC responses, not hand-written approximations, so the shapes and values under test are ones that genuinely occurred on chain.

| Fixture | What it is |
|---|---|
| `spl-transfer-finalized.json` | Successful, finalized SPL transfer of 10 USDC |
| `spl-transfer-confirmed.json` | Real transfer captured while still at `confirmed`, 13 confirmations |
| `spl-transfer-failed.json` | Failed transaction that still contains a parsed transfer instruction |
| `native-transfer.json` | Native SOL transfer crediting 2,997,290,000 lamports |
| `native-self-transfer.json` | Self-transfer that nets to zero after fee adjustment |

Coverage includes: valid payment, wrong recipient, wrong mint, wrong amount, failed transaction, insufficient finality, not found, reference mismatch, duplicate signature, cross-order signature reuse, persistence across restart, multi-process settlement races, reconciliation (attached signature, reference discovery, ATA discovery, expiry, ambiguity guards), u64 precision, RPC retry semantics, and the CLI end to end.

Re-capture fixtures if a devnet node prunes them:

```bash
npm run capture:fixtures -- <name> <signature> <description>
```

---

## Reproducing the devnet proof

Two independent forms of real-Solana evidence.

### 1. Verification against live devnet (no funding required)

```bash
npm run test:devnet
```

This verifies transactions that are permanently recorded on devnet, through real RPC, with no fixtures and no mocks. It includes a self-sourcing suite (`discovered.test.ts`) that finds a transfer currently on chain, reads the recipient, mint and amount out of the ledger, and asserts PayLatch accepts the true expectation and rejects every corrupted variant. Because it is not pinned to a signature, it keeps working after nodes prune history.

### 2. Originating a payment end to end (requires funding)

`apps/devnet-proof` creates its own SPL mint, mints supply, pays a fresh recipient with a Solana Pay reference key, and drives the whole flow through PayLatch: settle once, refuse the replay, reject four corrupted expectations against that same real transaction, then simulate a crash and prove reconciliation rediscovers a second payment by its reference. Evidence is written to `docs/devnet-proof.json`.

```bash
npm run devnet:keygen    # writes .devnet/payer.json (gitignored, mode 0600)
npm run devnet:status    # shows the address and whether it is funded
npm run devnet:proof     # runs the full proof
```

**This step requires funding a devnet address, which cannot be automated from this environment.** The public devnet faucet (`requestAirdrop` on `api.devnet.solana.com`) is rate limited per IP and currently returns:

```
429  You've either reached your airdrop limit today or the airdrop faucet has run dry.
```

`npm run devnet:status` prints the exact address to fund and the two ways to fund it. Once the address holds 0.05 SOL, `npm run devnet:proof` runs unattended.

---

## Limitations

Known and deliberate, in rough order of how likely they are to matter.

- **The devnet origination proof has not been executed.** The code is complete and typechecked, but no funded devnet payer was available. Everything else in this README has been run.
- **Reconciliation discovery is not an indexer.** No pagination; only the most recent page of signatures per address is examined. High-volume recipients need a `reference` key or external indexing.
- **Amount matching is exact.** No overpayment tolerance, no fee-on-transfer or Token-2022 transfer-hook accounting. Such tokens will report `WRONG_AMOUNT` when the received amount differs from the sent amount.
- **One RPC provider, no cross-checking.** A malicious or badly-behaved node can lie. Production systems handling material value should verify against two independent providers.
- **Webhook delivery is not implemented.** The outbox and its idempotency key exist; the delivery worker does not.
- **SQLite only.** Suitable for a single host. The `PaymentStore` interface is the intended seam for Postgres.
- **No reorg handling below `finalized`.** Settling at `confirmed` is a deliberate risk the caller takes; PayLatch does not watch for a settled transaction later being rolled back.
- **Devnet history is ephemeral.** Pinned-signature tests skip with a warning if a node has pruned them; the self-sourcing suite covers the same behaviour.
- **No rate-limit budgeting across payments.** `reconcile()` over many payments can exhaust a public endpoint's quota.

## Next milestones

Full detail, with implementation notes and definitions of done, is in
[`docs/ROADMAP.md`](docs/ROADMAP.md). `CLAUDE.md` records the invariants that
must not break when extending it.

The ordering there is deliberate: PayLatch's verification core is correct and
tested, so the work that matters most is what makes it *usable by someone else*.

1. **Publish `@paylatch/core` to npm.** Until then adoption requires a git clone.
2. **Webhook delivery worker** on the existing settlement outbox — at-least-once
   delivery, backoff, signed payloads, dead-letter. This is the gap between
   "safe to fulfil" and "actually fulfilled" when a process dies mid-fulfilment.
3. **Postgres store** implementing `PaymentStore` with `SELECT ... FOR UPDATE`,
   for multi-host deployments.
4. **Reorg handling below `finalized`**, emitting a compensating event if a
   transaction settled at `confirmed` is later dropped.
5. **Multi-provider verification**, requiring agreement between two RPC
   endpoints before settling.
6. **Paginated discovery** with a persisted cursor, and Token-2022 transfer-fee
   accounting.

## Scope

PayLatch deliberately does **not** include: a custom onchain program, tokens, NFTs, DAO tooling, swap routing, bridges, custodial wallets, fiat payments, a subscription billing engine, x402, AI features, or an analytics dashboard.

AI coding tools were used to build this repository. AI is not a feature of PayLatch.

## License

MIT
