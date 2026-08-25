# PayLatch — working notes for AI-assisted sessions

Read this before changing anything. It records the invariants that make this
project correct, and the reasoning behind decisions that look arbitrary but are
not.

## What this is

A Solana settlement layer. Given an expected payment and a transaction
signature, it decides whether a backend may safely fulfil an order — verifying
recipient, exact mint, exact amount, execution result and finality — and
guarantees that authorization happens **exactly once**.

It is a library first (`@paylatch/core`). The CLI, the web verifier and the
devnet proof runner are consumers of it, not the product.

## Commands

```bash
npm run typecheck     # all packages + examples + scripts (builds core first)
npm run build         # tsc emit, ESM + .d.ts
npm test              # 118 offline tests (builds first via pretest)
npm run test:devnet   # 10 integration tests against live Solana devnet
npm run build:web     # static bundle -> apps/web/public
npm run verify:all    # typecheck + build + test
```

CI runs typecheck, build, tests and the browser bundle on every push. Devnet
tests run too, but are allowed to fail without blocking, because they depend on
a public RPC endpoint.

## Invariants — do not break these

These are the properties the whole design exists to provide. A change that
weakens any of them is a bug even if every test passes.

1. **A signature settles at most one payment, once, forever.** Enforced by
   `settlements.signature` being a primary key inside an atomic transaction —
   not by application logic, which a retry or a second process can race. If you
   add a store, it must provide the same guarantee.

2. **`safeToFulfill: true` is returned by exactly one call per payment.** Only
   the call that actually acquires the latch. `verifyPayment` never changes
   state and its `safeToFulfill` is advisory only; fulfilment must be gated on
   `settlePayment`.

3. **Amounts are integer base units as `bigint`, everywhere.** No token amount
   ever passes through a `number` or a float. SQLite stores them as TEXT
   because its INTEGER would come back as a lossy double.

4. **An `UNKNOWN` check never yields `VALID_PAYMENT`.** If the ledger has not
   told us something, the payment is reported as not yet confirmed rather than
   assumed good.

5. **RPC failure is never a verification result.** A throttled or failed lookup
   raises. It must never degrade into `NOT_FOUND`, because that would make an
   unpaid order indistinguishable from a rate limit.

6. **Verification reads balance deltas, not instructions.** See below.

7. **`@paylatch/core` never signs anything and never touches a private key.**
   Key handling lives only in `apps/devnet-proof`.

## Why balance deltas, not instruction parsing

This is the single most important design decision and it is easy to "helpfully"
undo. PayLatch differences the validator's own pre/post balances. Parsing
transfer instructions is not sufficient because:

- the unchecked SPL `transfer` instruction **does not carry the mint**;
- transfers can happen inside a CPI, in any program's inner instructions;
- a **failed** transaction still contains well-formed transfer instructions —
  devnet tx `CJZvBjG5hCSA…TeFj` is committed as a fixture proving exactly this;
- token-program fees and Token-2022 hooks change what actually lands.

## Architecture seams

Two interfaces carry the extensibility. Extend through them; do not bypass them.

- **`TransactionSource`** (`src/solana/types.ts`) — read-only ledger access.
  Implementations: `RpcTransactionSource` (kit), `FixtureTransactionSource`
  (captured data). The engine never sees an RPC client.
- **`PaymentStore`** (`src/store/types.ts`) — durability, and the atomic settle
  contract. Implementations: `SqlitePaymentStore` (durable),
  `MemoryPaymentStore` (no native dependency, runs in a browser).

`verifyTransaction()` in `src/verify.ts` is **pure** — no I/O, no clock of its
own, no mutation. Keep it that way; it is why the settlement rules are
exhaustively testable.

## Testing conventions

- **Fixtures are real captured devnet responses**, recorded by
  `scripts/capture-fixtures.ts`. Do not hand-write mock RPC payloads; capture
  the real thing. If a fixture is pruned by a node, re-capture it.
- **Any new `PaymentStore` must pass `test/store-conformance.test.ts`**, which
  runs one suite against every implementation. That is what stops a second
  store from silently drifting from the first.
- Devnet tests live in `test/devnet/` and are excluded from the default run.
  They run serially, because public RPC rate limits hard.
- Synthetic transactions are acceptable **only** for arithmetic edge cases that
  cannot be sourced on demand (see `test/edge-cases.test.ts`), and must say so.

## Code conventions

- TypeScript, ESM, `"module": "nodenext"`. Relative imports carry the `.js`
  extension even in `.ts` sources.
- `strict`, plus `noUncheckedIndexedAccess` and `noUnusedLocals`. Indexing an
  array yields `T | undefined` on purpose; handle it rather than asserting.
- `verbatimModuleSyntax` — use `import type` for type-only imports.
- Comments explain *why*, not *what*. If a line looks odd, the comment should
  say what would break without it.
- **Validate library APIs against the real thing before writing code.** Several
  bugs in this repo's history came from assuming a shape; all were caught by
  probing live devnet or capturing a real response first.

## Deliberately out of scope

Do not add these. Each was considered and rejected.

- **A custom onchain program.** The ledger is the settlement source of truth.
  An onchain program would add deployment, upgrade authority and audit surface
  for no verification benefit.
- Tokens, NFTs, DAO tooling, swap routing, bridges, custodial wallets, fiat
  rails, a subscription billing engine, an analytics dashboard.
- **An indexer.** Reconciliation discovery is deliberately narrow. Integrate
  with an indexer rather than becoming one.
- AI features. AI builds this project; it is not a feature of it.

## Known gaps

Tracked properly in `docs/ROADMAP.md`. The short version: no webhook delivery
worker yet, SQLite only, exact-amount matching only, single RPC provider, no
reorg handling below `finalized`, and the devnet origination proof is written
but unexecuted for lack of a funded devnet account.
