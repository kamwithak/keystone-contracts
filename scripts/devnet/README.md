# Devnet scripts — ksUSD vault

Scripts for deploying and exercising the `keystone_finance` program (ksUSD vault) on Solana devnet.

> v1 hedges on **Phoenix Perps** (Ember USDC margin) with Kamino lending for idle USDC. There is no Drift path and no reverse-basis path in the program.

---

## Quick start

```bash
# 1. Devnet SOL (≥ 0.1 SOL)
# Visit https://faucet.solana.com
solana config set --url devnet
solana balance

# 2. Build + deploy (only needed when program source changes)
#    Devnet needs the `devnet` build: the mainnet binary pins mainnet USDC,
#    which does not exist on devnet, so `initialize` reverts InvalidMint.
#    This writes target/devnet/ and leaves target/deploy/ as the mainnet build.
export PATH="$HOME/.cargo/bin:$PATH"
npm run build:devnet

solana program deploy \
  --program-id target/deploy/keystone_finance-keypair.json \
  --url devnet \
  target/devnet/keystone_finance.so

# 3. Bootstrap the vault (initialize + set_oracles — the parked leg)
npx tsx scripts/devnet/v1.0-bootstrap.ts

# 4. (Optional) test USDC mint for end-to-end testing
npx tsx scripts/devnet/create-test-tokens.ts

# 5. Round-trip integration test
npx tsx scripts/devnet/test-roundtrip.ts
```

---

## Script reference

| Script | Purpose |
|---|---|
| `v1.0-bootstrap.ts` | Idempotent one-shot: `initialize → set_oracles → update_params`. The venue steps are **absent by necessity**, not skipped by default — see below. Mirrors `scripts/mainnet/init-v1.ts` for what it can. |
| `init.neutral.ts` | `initialize` only (legacy quick entry). Prefer `v1.0-bootstrap.ts` for new deploys. |
| `v1.0-rehearsal.ts` | Lifecycle smoke test with state assertions at each bootstrap step. |
| `create-test-tokens.ts` | Creates a devnet test USDC mint owned by your wallet. Updates `.devnet-config.json`. |
| `mint-more-tokens.ts` · `mint-to-address.ts` | Mint additional test USDC. |
| `test-roundtrip.ts` | End-to-end user-flow test: deposit → withdraw_instant → request_withdrawal → process_withdrawal. |
| `fund-wsol.ts` · `get-tokens.ts` · `test-oracle.ts` | Auxiliary utilities (token funding, oracle sanity checks). |

---

## Bootstrap sequence

Same as mainnet (`scripts/mainnet/v1.0-bootstrap.ts`):

```
1. initialize      → vault PDA, ksUSD mint, USDC ATA + reserve PDA, launch params
2. set_oracles     → pin Pyth SOL/USD + jitoSOL/USD
3. update_params   → reconcile authorized_keeper + optional caps
5. update_params   → reconcile keeper + optional OI caps
```

**Devnet cannot run the venues, and there is no flag for it.** `enable_lending` and `enable_phoenix` pin mainnet accounts, and every one is absent on devnet — the Phoenix program, its global config, the SOL-PERP market and canonical mint, the Kamino USDC reserve and its cToken mint. Both instructions preflight what they pin, so calling them here can only revert. The env toggles that used to offer it are gone.

What devnet IS for is the **parked leg** — `initialize · set_oracles · settle · deposit · withdraw · queued withdrawal` — which is every path a user touches while the vault holds no position, and which works with no venue at all.

For the venues and the full perp lifecycle (`enable_phoenix` · `open_position` · `close_position`), use the mainnet **fork**: `tests/fork/` clones those accounts from mainnet, and `scripts/fork/e2e.ts` walks the round trip.

---

## Round-trip test prerequisites

`test-roundtrip.ts` needs:

1. **Vault bootstrapped.** Run `v1.0-bootstrap.ts` first.
2. **Wallet has SOL.** ~0.05 SOL for rent + tx fees.
3. **Wallet has USDC.** The script mints test USDC automatically if the wallet holds mint authority on the vault's USDC mint.
4. **Vault is not paused.**

Strategy paths (`open_position`, `settle`, etc.) are NOT exercised here — use `scripts/fork/e2e.ts` and the keeper bot.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `wallet not found` | No keypair at `~/.config/solana/devnet.json` | `solana-keygen new --outfile ~/.config/solana/devnet.json` |
| `account_already_initialized` on init | Vault PDA already exists | Keep the existing vault, or deploy a fresh program ID |
| `insufficient SOL` | Wallet < 0.05 SOL | `solana airdrop 2` (devnet) |
| `InvalidMint` on deposit | User's USDC ATA on the wrong mint | Fetch `vault.usdcMint`, create the matching ATA |
| IDL stale | Forgot to `anchor idl build` after a source change | Rebuild IDL to `target/idl/keystone_finance.json` |
| `InsufficientLiquidityBuffer` on `withdraw_instant` | Vault doesn't have enough idle USDC | Use queued path (`request_withdrawal` + `process_withdrawal`) |

---

## Related

- [Mainnet bootstrap](../mainnet/v1.0-bootstrap.ts)
- [Fork e2e (Phoenix)](../fork/e2e.ts)
- [Keeper bot](../../gitbook/for-operators/keeper-bot.md)
