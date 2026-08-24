# Devnet proof

Two independent forms of real-Solana evidence. Neither uses a mock.

---

## 1. Verification against live devnet — no funding required

```bash
npm run test:devnet
```

**Status: executed, 10/10 passing.**

This drives the engine against a real RPC node (`https://api.devnet.solana.com`, solana-core 4.2.1) with no fixtures in the path. It covers:

| Test | What it proves |
|---|---|
| Verifies a real finalized SPL transfer | `VALID_PAYMENT`, `safeToFulfill: true`, correct observed amount and commitment |
| Settles it exactly once | second call refused; exactly one settlement event |
| Rejects a never-submitted signature | `NOT_FOUND` |
| Rejects a transaction that failed on chain | `TRANSACTION_FAILED` |
| Rejects mismatched recipient / mint / amount | `WRONG_RECIPIENT`, `WRONG_MINT`, `WRONG_AMOUNT` |
| Reads signature history for a real ATA | discovery RPC path works |
| Reconciles a pending payment from live history | discovery finds and settles it |
| Holds a transaction below required commitment | `NOT_CONFIRMED`, state `PENDING` |

`packages/core/test/devnet/discovered.test.ts` is **self-sourcing**: it samples transactions currently on chain, reads the recipient, mint and amount out of the ledger, then asserts PayLatch accepts the true expectation and rejects each corrupted variant. It is not pinned to any signature, so it keeps working after nodes prune history.

### Transactions used

| Purpose | Signature |
|---|---|
| Valid, finalized, 10 USDC | `5pZaQQbUsc3bHoLGhd1RoPs5VnW1DyD8KDEHoXTcgjeUNMUTBTfTGKpZYxaAkggH6Lmp8W1kgXGwH5jkTCFqxXto` |
| Failed on chain | `CJZvBjG5hCSAE7swtgwgJgWH6JoMn9duTTa3DA563r7A6KZjx3QVYqvTXJMjJUcBJcXtgyttj47GJ5tXCRkTeFj` |
| Native SOL transfer | `4pFgYm2P9EAbxQvkePuVjopKh9oX8b8x8CpS9bvvU6hNua6uXerwMxpTvx7waGx4JzA2sK2EStxeCSbJ9MRdTgw1` |

Inspect any of them:

```bash
curl -s https://api.devnet.solana.com -X POST -H 'Content-Type: application/json' -d '{
  "jsonrpc":"2.0","id":1,"method":"getTransaction",
  "params":["CJZvBjG5hCSAE7swtgwgJgWH6JoMn9duTTa3DA563r7A6KZjx3QVYqvTXJMjJUcBJcXtgyttj47GJ5tXCRkTeFj",
            {"encoding":"jsonParsed","maxSupportedTransactionVersion":0}]}' | jq '.result.meta.err'
```

That returns `{"InstructionError":[0,{"Custom":1}]}` while `.result.meta.innerInstructions` still shows a fully formed `spl-token` transfer. That single transaction is the clearest statement of why PayLatch exists.

---

## 2. Originating a payment end to end — BLOCKED on funding

**Status: implemented and typechecked, not executed.**

`apps/devnet-proof` performs the complete merchant flow:

1. create a fresh SPL mint (6 decimals);
2. mint supply to the payer;
3. create a fresh recipient and its associated token account;
4. **register the expected payment in PayLatch before paying**;
5. pay with `transferChecked`, including a Solana Pay reference key as a read-only account;
6. wait for `finalized`;
7. `settlePayment` → expect `APPLIED`, `safeToFulfill: true`;
8. `settlePayment` again → expect refusal;
9. run four corrupted expectations against that same real signature → expect `WRONG_AMOUNT`, `WRONG_MINT`, `WRONG_RECIPIENT`, `REFERENCE_MISMATCH`;
10. register a second order, pay it, **close the store to simulate a crash**, reopen, and prove `reconcile({ discover: true })` rediscovers it by reference key;
11. write all evidence to `docs/devnet-proof.json`.

### The blocker

Originating a transaction requires a funded devnet account. The public faucet is rate limited per IP and returns:

```
$ curl -s https://api.devnet.solana.com -X POST -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"requestAirdrop","params":["<address>",1000000000]}'

{"jsonrpc":"2.0","error":{"code":429,"message":"You've either reached your airdrop limit
today or the airdrop faucet has run dry. Please visit https://faucet.solana.com for
alternate sources of test SOL"}}
```

Alternate public devnet RPC providers (Helius, Ankr) require an API key. `https://faucet.solana.com` requires a browser and a captcha.

### To unblock

A keypair has already been generated at `.devnet/payer.json` (gitignored, mode 0600):

```
6Uxt5ztPSDvZBK2PC9NqwuaxQ1jAfdMH5bNqarfBDUva
```

Fund it with **0.05 SOL on devnet** (1 SOL is the usual faucet grant and is ample), by either:

1. Opening <https://faucet.solana.com>, selecting **devnet**, and pasting that address; or
2. `solana airdrop 1 6Uxt5ztPSDvZBK2PC9NqwuaxQ1jAfdMH5bNqarfBDUva --url devnet` if the Solana CLI is installed and authenticated.

Then:

```bash
npm run devnet:status   # confirms funded: yes
npm run devnet:proof    # runs unattended, writes docs/devnet-proof.json
```

To use a different key instead, point `PAYLATCH_PAYER_KEYPAIR` at any Solana CLI keypair file (the 64-number JSON array format, e.g. `~/.config/solana/id.json`).

### Expected cost

Well under 0.02 SOL: mint account rent (~0.0015), two associated token accounts (~0.002 each), and a handful of 5,000-lamport fees.

---

## Fixtures

`packages/core/test/fixtures/*.json` are verbatim captured devnet RPC responses, recorded by `scripts/capture-fixtures.ts`. Each records the endpoint and capture timestamp. They exist so the offline suite tests real shapes and real values.

Re-capture after pruning:

```bash
npm run capture:fixtures -- spl-transfer-finalized <signature> "description"
```
