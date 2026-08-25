# PayLatch roadmap

Written to be picked up months later. Each item states what it is, why it
matters, how to build it, and what "done" means.

## The honest strategic picture

PayLatch's verification core is correct and tested. **Its hardest problem is
not technical — it is adoption.** A settlement layer nobody installs is worth
nothing, however correct it is.

That shapes the ordering below. Tier 1 exists to make PayLatch *usable by
someone else*. Tier 2 is correctness that real money demands once someone
actually uses it. Tier 3 is ecosystem integration that only pays off after
Tier 1 lands.

The most common way a project like this dies is building Tier 2 and 3 forever
because they are more interesting, while Tier 1 sits unfinished. Resist that.

---

# Tier 1 — make it adoptable

## 1.1 Publish `@paylatch/core` to npm

**Why:** until this exists, adoption requires `git clone`, which means adoption
is zero. This is the single highest-value item in the document.

**Work:**
- `npm publish --access public` under the `@paylatch` scope (claim the org).
- Verify the published tarball: `npm pack` and confirm `dist/`, both export
  paths (`.` and `./sqlite`), and that `better-sqlite3` is not pulled in by the
  main entry.
- Add a `prepublishOnly` script running `npm run verify:all`.
- Consider publishing `@paylatch/core` with `MemoryPaymentStore` in the main
  entry (already done) so browser consumers need no native dependency.

**Done when:** `npm i @paylatch/core` in a fresh directory, followed by the
README quickstart, verifies a real devnet transaction.

## 1.2 Webhook delivery worker

**Why:** this is the gap between *"safe to fulfil"* and *"actually fulfilled"*.
A process that dies between settling and calling the fulfilment code loses the
order. The outbox table, its unique idempotency key and `markEventDelivered`
already exist — nothing consumes them. Real merchant backends will not adopt
PayLatch without this.

**Work:**
- New package `@paylatch/webhooks`, or `src/delivery/` in core behind a subpath
  export. Prefer a separate package: delivery needs HTTP and retry policy that
  the verification core should not carry.
- Poll `listEvents({ undeliveredOnly: true })`, POST the event, call
  `markEventDelivered` on 2xx.
- **Signing:** HMAC-SHA256 over `timestamp.body` with a per-endpoint secret, in
  a `PayLatch-Signature` header, plus `PayLatch-Timestamp`. Follow the Stripe
  convention; receivers must reject timestamps outside a tolerance window to
  stop replay.
- **Backoff:** exponential with jitter, capped. Persist `attempts` and
  `next_attempt_at` on the event row (schema migration needed).
- **Dead letter:** after N failures, mark the event dead and stop. Never drop
  silently.
- **At-least-once, not exactly-once.** Say so loudly in the docs, and ship a
  documented receiver pattern that dedupes on `idempotencyKey`.
- Add a `claimEvent`-style lease so two workers cannot deliver the same event
  concurrently (`UPDATE ... SET locked_until = ? WHERE id = ? AND locked_until < ?`).

**Done when:** crash-injection tests pass — kill the worker mid-delivery, at
several points, and prove every settled payment is eventually delivered and
never double-delivered to a deduping receiver.

## 1.3 Postgres store

**Why:** SQLite is single-host. Any real deployment runs more than one process.
The interface seam already exists and has two conforming implementations, so a
third is contained work.

**Work:**
- Implement `PaymentStore` over `pg`.
- Replace `BEGIN IMMEDIATE` with `SELECT ... FOR UPDATE` on the payment row
  inside a `READ COMMITTED` transaction; keep the unique constraint on
  `settlements.signature` as the real guarantee.
- Amounts as `NUMERIC(39,0)` or TEXT — **never** `bigint`/`int8` without
  checking the driver's JS mapping, and never a float.
- Ship migrations (plain SQL files are fine; avoid pulling in a heavy ORM).

**Done when:** it passes `test/store-conformance.test.ts` unmodified, plus a
multi-process race test equivalent to the SQLite one.

## 1.4 A worked integration example

**Why:** people copy examples, they do not read API docs. One realistic
checkout flow is worth more than a page of prose.

**Work:** a small Express/Hono service — create order, return a Solana Pay URL
with a reference key, poll or receive webhook, fulfil exactly once. Include the
failure paths, not just the happy one.

**Done when:** someone can clone it, point it at devnet, and complete a purchase.

---

# Tier 2 — correctness real money demands

## 2.1 Reorg handling below `finalized`

**Why:** settling at `confirmed` is a deliberate risk the caller takes for
latency. PayLatch currently does not watch for a settled transaction later
being dropped. For anyone settling at `confirmed`, this is a real loss vector.

**Work:** track payments settled at `confirmed` in a watch list; re-check until
the signature reaches `finalized`; if it disappears, emit a compensating
`payment.reverted` event and move the payment to a `REVERTED` state. Do **not**
silently un-settle — the fulfilment already happened, so the application needs
to be told.

**Done when:** a test using a fixture source simulates a dropped transaction and
proves the compensating event fires exactly once.

## 2.2 Multi-provider verification

**Why:** a single RPC provider is a single point of trust. A malicious or
malfunctioning node can assert a payment that did not happen.

**Work:** a `QuorumTransactionSource` wrapping N sources, requiring agreement on
the fields that matter (err, credits, commitment). Disagreement raises rather
than picking a winner.

**Done when:** disagreement between two providers produces a raised error, never
a `VALID_PAYMENT`.

## 2.3 Paginated discovery with a persisted cursor

**Why:** discovery currently scans only the most recent page per address, so a
busy recipient's payment can fall off the end.

**Work:** page `getSignaturesForAddress` with `before`, persist the last-seen
signature per (address, mint), and make reconciliation a bounded sweep from the
cursor forward.

**Done when:** a recipient with thousands of transactions still has its payment
discovered.

## 2.4 Token-2022 transfer fees and hooks

**Why:** for fee-bearing tokens, the amount received is legitimately less than
the amount sent, and PayLatch currently reports `WRONG_AMOUNT`.

**Work:** read the mint's `TransferFeeConfig` extension and verify against the
post-fee expected amount. Decide explicitly whether the merchant expects gross
or net, and make it a field on the expected payment rather than a guess.

**Done when:** a real Token-2022 fee-bearing transfer on devnet verifies.

## 2.5 Overpayment policy

Currently exact-match only. Add an explicit, opt-in `acceptOverpayment` or a
tolerance band — not a silent default. Underpayment must stay a rejection.

---

# Tier 3 — ecosystem integration

Only worth doing once Tier 1 has real users.

- **Solana Pay** — the `reference` key mechanism is already implemented.
  Generating `solana:` payment URLs and QR codes is a small addition that makes
  PayLatch drop-in for existing Solana Pay checkouts.
- **Provider webhooks (Helius, Triton)** — replace polling reconciliation with
  push. Large efficiency win, and removes most rate-limit pressure. Keep polling
  as the fallback; never depend on a single delivery path.
- **Yellowstone gRPC / Geyser** — real-time streaming for high-volume merchants.
  Only if someone actually has that volume.
- **Squads multisig** — recipients that are multisig treasuries. Verification
  already works (it reads balances, not signers); the value is documentation and
  a worked example.

---

# What not to build

Each of these was considered and rejected. Reconsider only with a concrete
reason, and write it down here.

- **A custom onchain program.** The ledger already is the source of truth. A
  program adds deployment, upgrade authority and audit surface for no
  verification benefit.
- **An indexer.** Integrate with one instead. Reconciliation is deliberately
  narrow.
- **A token, NFTs, DAO tooling, swap routing, bridges, custodial wallets, fiat
  rails, a subscription billing engine, an analytics dashboard.**
- **AI features.** AI builds this project; it is not a feature of it.

---

# Resuming work

```bash
npm install && npm run verify:all      # should be green before you change anything
npm run test:devnet                    # confirms live RPC still serves the fixtures
```

Read `CLAUDE.md` first — it records the invariants that must not break.

Fixtures are real captured devnet responses. If a public node has pruned one,
the pinned devnet tests skip with a warning rather than fail; re-capture with
`npm run capture:fixtures -- <name> <signature> "<description>"`.

The devnet origination proof (`npm run devnet:proof`) still needs a funded
devnet account; `docs/devnet-proof.md` names the address and the blocker.
