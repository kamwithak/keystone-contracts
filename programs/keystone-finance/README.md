# Keystone Finance — ksUSD vault

**Program ID (devnet):** `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` (`declare_id!` in `src/lib.rs`)

Single-program ksUSD vault. It holds jitoSOL and shorts the same amount of SOL on **Phoenix Perps**, so SOL's price moves cancel and what's left is the staking yield — paid in dollars. Gross SOL exposure stays ≈ 0 while the hedge is on.

Staking is the engine; funding is a smaller second source. The short is what buys price protection, not what earns the return.

- **Normal** (`PositionMode = 1`) — jitoSOL held **unlevered** as the spot leg, short SOL-PERP on **Phoenix** at 1× notional, margined by USDC posted through **Ember** (`open_position` / `close_position` / `add_margin`; `enable_phoenix` one-time). Phoenix margin is USDC-only, so the jitoSOL is *not* posted as collateral.
- **Idle / parked** (`PositionMode = 0`) — the hedge costs more than it earns, so capital sits in Kamino USDC lending (`lend_idle_usdc` / `lend_reserve`).
- **WindDown** (`PositionMode = 3`) — terminal, admin-set. Deposits and new positions blocked; shareholders claim pro-rata USDC via `claim_wind_down`.

> **Reverse basis is gone.** `PositionMode = 2` is retired and `enable_reverse` / `open_reverse` / `close_reverse` no longer exist. It was the only path that borrowed jitoSOL on Kamino, and the backtest put its contribution near zero.

Users `deposit` USDC → mint ksUSD; redeem via `withdraw_instant` (liquidity buffer) or `request_withdrawal` → permissionless `process_withdrawal` crank; `claim_wind_down` if the protocol is retired. `settle` is a **permissionless** crank (NAV refresh, jitoSOL depeg guard, funding EMA — though only the authorized keeper's funding value is applied); `attest_nav` and the strategy surface are keeper-gated, and `authorized_keeper` is blocked by default.

**NAV ownership differs by mode, and it matters:** while `Idle`, `settle` fully recomputes NAV and stamps `last_nav_attest_ts`. While `Normal`, it deliberately does not — `attest_nav` owns NAV there, so a stalled attester is caught by settle's 2-hour auto-pause (`NavAttesterStalled`) rather than silently freezing every user path.

**Docs:** [Strategy & Modes](../../gitbook/strategies/strategy-and-modes.md) · [Instructions](../../gitbook/for-developers/instructions.md) · [Accounts / PDAs](../../gitbook/for-developers/accounts.md)

**On-chain layout:** `Vault` in [`src/state/vault.rs`](src/state/vault.rs) · **Errors:** [`src/errors.rs`](src/errors.rs)

---

## Dependencies

```toml
anchor-lang = "0.31.1"
anchor-spl  = "0.31.1"
pyth-solana-receiver-sdk = "0.3"
```

External: Pyth (SOL/USD, jitoSOL/USD) · Jito stake pool (jitoSOL/SOL redemption rate, the depeg baseline) · Jupiter V6 (swaps) · **Phoenix Perps** SOL-PERP with **Ember** USDC margin · **Kamino KLend** (USDC lending only — v1 never borrows).

---

## Build & test

```bash
# Host unit tests. The rustup default toolchain here is `solana`, whose rustc is
# too old for some deps — pin stable explicitly.
export PATH="$HOME/.cargo/bin:$PATH"
cargo +stable test --manifest-path programs/keystone-finance/Cargo.toml

# BPF build + IDL. The PATH export matters: /opt/homebrew/bin/cargo is a real
# cargo and does not understand the `+toolchain` directives anchor emits.
anchor build
```

Policy tests (TypeScript mirrors of the Rust formulas) live at the repo root: `npm test`.
