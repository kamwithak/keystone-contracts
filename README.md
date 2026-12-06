# Keystone Finance

ksUSD, a Solana vault: jitoSOL staking yield with SOL's price hedged by a Phoenix SOL-PERP short, parked in Kamino USDC lending when the hedge doesn't pay. The vault is an Anchor program in Rust; the keeper bot that runs it is TypeScript.

**Keystone has shut down.** It never launched and never held user funds. The program is unaudited and was never deployed to mainnet.

It ran on devnet, and both modes are tested end to end against cloned mainnet state. The web app is in [keystone-frontend](https://github.com/kamwithak/keystone-frontend).

**ksUSD — Solana staking yield, hedged. It converts SOL staking yield into dollar yield.**

> jitoSOL staking yield with the price hedged away on Phoenix SOL-PERP, plus USDC lending carry on Kamino — captured by one Anchor program, expressed as one share token.

Deposit USDC → mint ksUSD at the current share price → the share price drifts up as jitoSOL staking yield, Phoenix SOL-PERP funding, and USDC lending carry accrue into the vault. Withdraw instantly out of the liquidity buffer, or queue beyond it. One program. One PDA-owned vault. One share mint.

**Staking is the steady engine.** The short exists to cancel SOL's price moves, which is what turns a volatile staking yield into a dollar yield.

Funding is the volatile second source. Over the backtest window its median day was +1.25% APR, its months ranged from −14% to +22%, and it was the larger marginal leg. When holding the short costs more than the position earns, the vault closes it and parks in USDC lending.

---

## Architecture

One Anchor program, `keystone_finance`, implements the ksUSD vault end to end: one state struct (`Vault`), one share token (ksUSD).

The program is Rust. The TypeScript is the keeper bot that runs it, plus the tests, the mainnet-fork harness and the backtest.

```
┌──────────────────────────────────────────────────────────┐
│                        ksUSD vault                       │
│  PDA seeds: [b"vault"]                                   │
│  Mints/burns ksUSD · holds NAV · signs every CPI         │
├──────────────────────────────────────────────────────────┤
│  Phoenix SOL-PERP (Ember USDC margin)                    │
│  Kamino KLend  ←→  Jupiter V6 swap                       │
│  Pyth (SOL/USD, jitoSOL/USD) · Jito stake pool (depeg)   │
└──────────────────────────────────────────────────────────┘
```

| Mode | Active when | What it holds |
|---|---|---|
| **Normal** (`1`) | Funding clears the keeper's **dynamic threshold** (below) | jitoSOL held unlevered as the spot leg + short SOL-PERP on Phoenix at 1× notional, margined by USDC posted through Ember |
| **Idle** (`0`) | It doesn't — holding the short costs more than the position earns | All capital in USDC, lent on Kamino via `lend_idle_usdc` |
| **WindDown** | Admin-set, terminal | Deposits + new positions blocked; shareholders claim pro-rata USDC via `claim_wind_down` |

**The threshold is derived, not configured.** It is the funding rate at which hedging beats simply lending, computed each tick by the keeper from *measured* rates (`computeDynamicThresholdBps`):

```
breakeven = lendApy / (1 − marginFraction) − stakeApy + perpFees
threshold = max(funding_threshold_normal_bps, breakeven + riskBuffer)
```

`lendApy` is the realized Kamino rate the keeper reads on-chain; `stakeApy` is the jitoSOL staking rate. At the measured rates (Kamino USDC 4.51%, jitoSOL 4.94%), margin-adjusted lending sits just above staking, so the breakeven is **+0.12% APR**. Staking covers almost all of the cost of holding the short, which is why the entry rule is set by the staking-vs-lending spread rather than by funding alone.

The on-chain `funding_threshold_normal_bps` is a safety floor on that computation (`max(...)`). It ships at +12 bps, the same break-even, so the program will not open a short below +0.12% funding. `init-v1.ts` refuses to initialize on mainnet without a live measured lending rate rather than falling back to a constant.

Mode switches are gated three ways. The first is a smoothed funding signal (EMA, τ ≈ 7d) maintained on-chain by `settle`. The second is a ±3pp hysteresis band around the threshold (entry +3.12%, exit −2.88%), which covers the round-trip switch cost, the biggest yield leak at near-zero funding. The third is a min-dwell timer (default 12h).

Only the authorized keeper's funding value feeds the EMA; the crank itself is permissionless. Drawdown ≥ `emergency_close_dd_bps` (default 5%), sustained across `consecutive_dd_settles_required` settles, makes `emergency_close` permissionless.

---

## Instructions

26 entry points across user / strategy / admin surfaces.

| Group | Instructions |
|---|---|
| **One-time setup** (admin) | `initialize`, `enable_phoenix`, `enable_lending`, `set_oracles` |
| **User** (anyone) | `deposit`, `withdraw_instant`, `request_withdrawal`, `process_withdrawal`, `claim_wind_down` |
| **Strategy** (keeper-gated) | `open_position`, `close_position`, `rebalance_hedge`, `reduce_position`, `add_margin`, `settle`, `attest_nav`, `emergency_close` |
| **Lending** (keeper-gated) | `lend_idle_usdc`, `unlend_usdc` |
| **Admin** | `set_pause`, `update_params`, `collect_fees`, `transfer_admin`, `accept_admin`, `reset_peak`, `init_wind_down` |

`settle` and `emergency_close` are permissionless by design, and `reduce_position` becomes permissionless below the hard margin floor. The rest of the strategy surface is gated on `authorized_keeper`, which is blocked by default.

Full reference: **[Instructions](gitbook/for-developers/instructions.md)** · [Accounts](gitbook/for-developers/accounts.md) · [Events](gitbook/for-developers/events.md) · [Errors](gitbook/for-developers/errors.md).

---

## Yield sources

| Source | Active when | Mechanism |
|---|---|---|
| jitoSOL staking yield | Normal mode | The steady source. Embedded in the jitoSOL/SOL redemption rate, earned on the unlevered spot leg while the short cancels SOL's price moves |
| Phoenix SOL-PERP funding | Normal mode | Paid to the short when funding is positive. Measured on Phoenix at +3.49% APR mean over the backtest window, swinging between −14% and +22% by month. The larger marginal leg on this window, and the volatile one |
| USDC lending carry | Always (buffer + parked capital) | Kamino USDC reserve via `lend_idle_usdc`. |

Backtested over every complete month Phoenix has quoted a SOL perp (2025-11-19 → 2026-09-30, 316 days): 7.84% gross and **7.19% net** of fees, so $100 → $106.19, with a −0.314% max drawdown. The vault was hedged on 57.9% of days across 4 mode switches, and beat holding USDC in Kamino at 4.51% (7-day median, measured 2026-10-13) by 268 bps.

Funding is Phoenix's own, unscaled; staking is jitoSOL's 4.94% published pool APY, not Solana's 5.30% network rate. Phoenix margin is USDC-only, so the jitoSOL leg is held unlevered spot rather than posted as collateral, and that haircut is in the result.

The window's last month, September 2026 (+22% funding), is the venue's best on record. Ending the window a month earlier gives 5.86% net, so don't extrapolate. Methodology: [reference/historical-simulation.md](gitbook/reference/historical-simulation.md).

---

## Repository layout

```
keystone-contracts/
├── programs/
│   └── keystone-finance/             # The only program. Implements ksUSD vault.
│       └── src/
│           ├── lib.rs                # Anchor entrypoint — 26 instructions
│           ├── state/vault.rs        # Vault + WithdrawalRequest accounts
│           ├── errors.rs             # KsusdError enum
│           ├── instructions/         # One file per ix
│           └── utils/                # phoenix_cpi, kamino, jupiter_swap, oracle
├── scripts/
│   ├── keeper/                       # the keeper: index · status · settle-only · duties/
│   ├── lib/                          # shared: env · wallet · tx · state · vault · kamino · policy
│   ├── mainnet/                      # deploy · init-v1 · set-params · freeze-check · oracle-doctor
│   ├── devnet/                       # v1.0-bootstrap · test-roundtrip · test-oracle
│   ├── fork/                         # mainnet-fork harness (start-fork · prepare-phoenix-fork · e2e)
│   ├── onboard/                      # Phoenix trader capability grant (@solana/kit v2, isolated)
│   ├── simulations/                  # V2 daily backtest (npm run fund:backtest)
│   ├── calculations/                 # NAV / share-price helpers
│   └── queries/                      # On-chain readers
├── gitbook/                          # Documentation source (GitBook root)
├── docs/                             # Runbook, capacity caps, venue findings, audit notes
├── idl/                              # Generated IDL (target/idl is the build output)
└── tests/                            # Integration tests
```

---

## Quick start (devnet)

```bash
# Build (rustup cargo on PATH; anchor build uses platform-tools)
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
anchor build

# Deploy
solana program deploy \
  --program-id target/deploy/keystone_finance-keypair.json \
  --url devnet \
  target/deploy/keystone_finance.so

# Refresh IDL
PATH="$HOME/.cargo/bin:$PATH" anchor idl build -o target/idl/keystone_finance.json

# Initialize the vault (idempotent)
npx tsx scripts/devnet/v1.0-bootstrap.ts

# Round-trip user flow (deposit · instant withdraw · request + process)
npx tsx scripts/devnet/test-roundtrip.ts
```

Scripts live in [`scripts/devnet/`](scripts/devnet/). This is repo-local setup, deliberately not in the published docs.

---

## Tests

```bash
npm run test:rust            # program unit tests
npm test                     # keeper and policy tests
scripts/fork/start-fork.sh   # boot a local validator with cloned mainnet state
npm run test:fork            # end to end against it
```

The fork clones Phoenix, Ember, Kamino, Jupiter and Pyth accounts; details in [tests/fork/README.md](tests/fork/README.md).

---

## Mainnet deploy

One script covers build → preflight → deploy → binary verification → IDL → deploy record. It refuses any cluster that isn't mainnet-beta unless you pass `--rehearse`.

```bash
npm run mainnet:deploy:check     # every check, zero transactions — run this first

SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY \
MAINNET_AUTHORITY_PATH=~/.config/solana/mainnet.json \
  npm run mainnet:deploy         # prompts for the phrase DEPLOY MAINNET

npm run init                     # then initialize the vault (idempotent)
```

Full options and failure recovery: [scripts/mainnet/README.md](scripts/mainnet/README.md#program-deploy) · launch gate: [gitbook/deployment/mainnet-checklist.md](gitbook/deployment/mainnet-checklist.md).

---

## Keeper

One keeper: `scripts/keeper/`. Per tick it runs 14 duties in order:

```
preflight → oracle-refresh → settle → attest-nav → margin-health → emergency
  → rebalance → harvest → post-harvest-settle → queue-drain → kamino-idle
  → queue-unwind → regime → watchdog
```

`oracle-refresh` and `settle` run near the front because while parked `settle` is
the only thing refreshing `last_nav_attest_ts`, and users cannot deposit or
withdraw once that goes 30 minutes stale — which is also why `KEEPER_INTERVAL`
is capped at 900s on mainnet. Only `preflight` is critical: a failure in any
other duty alerts and the tick continues.

**v1 was built to ship parked-only.** The perp duties in `duties/tier-b.ts` are documented seams, behind the `KEEPER_PERP` interlock and off by default: `open_position` / `close_position` need the Ellipsis capability grant on the vault's trader PDA, and `attest_nav` needs a Phoenix margin + settled-PnL reader. The regime duty computes and logs the transition it *would* make without building an instruction, which validates the threshold model against live funding while parked.

```bash
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com \
KEEPER_WALLET_PATH=~/.config/solana/keeper.json \
npm run keeper

# Monitor-only mode
KEEPER_MODE=dry-run npm run keeper
```

Setup + cadence: [gitbook/for-operators/keeper-bot.md](gitbook/for-operators/keeper-bot.md).

---

## Program

| Network | Program ID | Status |
|---|---|---|
| Devnet | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` | Deployed |
| Mainnet | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` | Never deployed |

---

## Security

- **Audit:** none.
- **Emergency pause:** `set_pause` halts new deposits + new positions; instant withdrawals stay open.
- **Drawdown auto-trip:** `emergency_close` is permissionless once `(peak − current) / peak ≥ emergency_close_dd_bps`.
- **NAV change cap:** `max_nav_change_bps_per_hour` bounds `attest_nav` deltas (default ±10%/hr).
- **Two-step admin transfer:** `transfer_admin` + `accept_admin`; multisig (Squads) is the intended end-state.
- **Wind-down path:** `init_wind_down` blocks new state; shareholders claim pro-rata USDC via `claim_wind_down`.

[Pre-mainnet audit notes](docs/PRE_MAINNET_AUDIT.md) · [Security model](gitbook/reference/security.md).

Don't deploy it with real funds.

---

## Documentation

Start at [gitbook/README.md](gitbook/README.md). Map:

- **Users:** [Deposit](gitbook/keystone-finance/deposit.md) · [Withdraw](gitbook/keystone-finance/withdraw.md) · [Check position](gitbook/keystone-finance/check-position.md)
- **Builders:** [Quick start](gitbook/for-developers/quick-start.md) · [Instructions](gitbook/for-developers/instructions.md) · [Accounts](gitbook/for-developers/accounts.md) · [Events](gitbook/for-developers/events.md) · [Errors](gitbook/for-developers/errors.md)
- **Operators:** [Admin ops](gitbook/for-operators/admin-ops.md) · [Keeper bot](gitbook/for-operators/keeper-bot.md) · [Monitoring](gitbook/for-operators/monitoring.md)
- **Reference:** [Whitepaper](gitbook/reference/whitepaper.md) · [Historical simulation](gitbook/reference/historical-simulation.md) · [Fees](gitbook/reference/fees.md) · [NAV](gitbook/reference/nav-calculation.md) · [Protocols](gitbook/reference/protocols.md) · [Security](gitbook/reference/security.md)


---

## License

See [LICENSE](./LICENSE).
