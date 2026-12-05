# Mainnet Scripts

Operational scripts for the ksUSD vault on mainnet — bootstrap, keeper, address verification.

One program (`keystone_finance`), one vault, hedged on **Phoenix Perps** (Ember USDC margin). `deploy-mainnet.sh` puts the program on-chain and `init-v1.ts` is the single entry point for first-time vault setup. The keeper lives in [`scripts/keeper/`](../keeper) (run it with `npm run keeper`).

---

## Files

| Script | Purpose |
|---|---|
| `deploy-mainnet.sh` | One-command program deploy: preflight → build → deploy/upgrade → binary verification → on-chain IDL → deployment record. Run this **before** `init-v1.ts`. |
| `init-v1.ts` | Idempotent one-shot for `initialize → enable_phoenix → enable_lending → set_oracles`. Preflights every pinned account, skips steps already done. |
| `set-params.ts` | `update_params` for the admin-only params `initialize` leaves at 0 — above all `max_rebalance_clip_lots` and `max_position_base_lots`. Idempotent, `DRY_RUN=1`, reads the write back. `npm run params:set` |
| `freeze-check.ts` | Is this tree deployable right now? Build/IDL/args/oracles/keeper balance, plus whether the rebalancer's bounds are actually set. `npm run freeze:check` |
| `oracle-doctor.ts` | Are the vault's oracles usable right now, split by valuation vs depeg bounds. `npm run oracle:doctor` |
| _(keeper)_ | Lives in `scripts/keeper/`; `npm run keeper`. Tick order is in the Keeper section below. |
| `setup-jupiter-referral.ts` | One-time helper to register a Jupiter referral account for the vault. ⚠️ orphaned — `lib/jupiter.ts` does not send the referral accounts it creates. |

---

## Program deploy

`deploy-mainnet.sh` is the whole path from an audited commit to a live, verified program. It refuses to run against anything but mainnet-beta unless you pass `--rehearse`.

```bash
# 1. Preflight — every check, zero transactions. Run this first, always.
npm run mainnet:deploy:check

# 2. Deploy for real (prompts for the phrase DEPLOY MAINNET)
SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY \
MAINNET_AUTHORITY_PATH=~/.config/solana/mainnet.json \
  npm run mainnet:deploy

# 3. Re-verify the on-chain binary against the local build at any time
npm run mainnet:deploy:verify
```

What preflight refuses to let past:

| Check | Failure mode it prevents |
|---|---|
| RPC genesis hash | Deploying to devnet believing it's mainnet (or the reverse) |
| Clean git worktree | A live binary that traces to no commit (`--allow-dirty` to override) |
| `declare_id!` == program keypair == `Anchor.toml [programs.mainnet]` | A binary that can never be invoked at the address it was deployed to |
| Program-account state | Silently re-deploying over a live program, or an upgrade against an authority you don't hold |
| Balance vs. computed rent | A half-uploaded program and a stranded buffer |

After the deploy it dumps the on-chain binary, hashes it against the local `.so`, and refuses to report success on a mismatch. Every run writes `deployments/mainnet-<utc>.json` — commit, sha256, signature, authority, toolchain versions.

Useful flags:

```bash
--rehearse                  # allow devnet/localnet, so the exact path can be dress-rehearsed
--buffer <path|pubkey>      # resume a failed deploy (the buffer keypair is kept under deployments/buffers/)
--transfer-authority <PK>   # hand upgrade authority to the Squads multisig after a verified deploy
--rotate-id                 # mint a fresh program keypair + print the declare_id!/Anchor.toml edits
--priority-fee N            # µlamports/CU, default 50000 — raise when the network is congested
--headroom N                # spare programdata bytes on first deploy, default 65536
```

If a deploy dies mid-upload, **don't re-run it blind** — the buffer holds several SOL of rent. The failure message prints the exact `--buffer` resume command and the `solana program close` that refunds it.

---

## Bootstrap (vault init, after the program is live)

```bash
export SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
export WALLET_PATH=~/.config/solana/admin.json
export KEEPER_PUBKEY=<base58 of the keeper signer>
export PHOENIX_PERP_ASSET_ID=<u64>   # REQUIRED on mainnet — read it, don't guess it

# Always dry-run first — it resolves every pinned account against the live RPC
# and encodes each instruction against the deployed IDL, without sending.
npm run init:dry

npm run init
```

Sequence the script walks:

```
1. initialize      → vault PDA, ksUSD mint, main USDC ATA,
                     launch risk params, authorized_keeper
2. enable_phoenix  → pin Phoenix SOL-PERP market / global config / canonical mint;
                     create the Ember margin ATA
3. enable_lending  → pin Kamino USDC reserve; create idle + reserve cToken accounts
4. set_oracles     → pin Pyth SOL/USD + jitoSOL/USD pull oracles
```

There is no reverse-basis path: the program has no `enable_reverse` and never borrows jitoSOL.

Before any step runs, the script preflights every address it is about to freeze into vault state — each must exist and be owned by the program it claims to be. Nothing un-pins Phoenix or the Kamino reserve afterwards, so a typo there is permanent.

`PHOENIX_PERP_ASSET_ID` is likewise frozen into vault state and drives every position read, so the script refuses to guess it on mainnet. Read the live value with `npm run phoenix:asset-id` (prints `assetId`).

`enable_phoenix` only *pins* accounts and creates the vault's canonical-collateral ATA — the Phoenix trader itself is registered and capability-granted off-chain via the Rise SDK. So it does **not** wait on the grant, and it always runs at init: it is `admin`-signed, and once admin moves to the multisig every deferred call costs a multisig transaction, plus the ATA's rent payer becomes the multisig too.

| Env | Default | Effect |
|---|---|---|
| `DRY_RUN=1` | off | Resolve + encode every planned ix against the deployed IDL, send nothing |
| `PHOENIX_PERP_ASSET_ID` | — | Required on mainnet. Read from the live PerpAssetMap: `npm run phoenix:asset-id` |
| `KEEPER_PUBKEY` | admin wallet | `authorized_keeper` written at `initialize` |
| `DEPOSIT_CAP_USDC` | `500000` | Launch cap in **whole USDC**. Venue-derived: `min(15% Phoenix OI, 25% of 30-day median volume)`. Recompute with `npm run phoenix:capacity`. |
| `FUNDING_THRESHOLD_BPS` | `12` | On-chain safety floor (see below) |
| `SOL_ORACLE` / `JITOSOL_ORACLE` | pinned defaults | Override the Pyth pull-oracle accounts |
| `WALLET_PATH` | solana CLI wallet | Admin/deployer keypair |

Launch params the script writes: 10% liquidity buffer · **+12 bps funding floor** · 20% perf fee · 12h dwell · 5% emergency-close drawdown over 2 consecutive settles · 5% LST depeg · ±10%/hr NAV cap · $500k deposit cap.

The funding floor is a *safety* bound, not the trading signal. At +12 it is the basis-vs-parked break-even at the 4.51% lending rate and jitoSOL's 4.94% pool APY, so re-derive it whenever either rate is re-measured.

It gates `open_position` only, so the program will not open a short below +0.12% funding. An open short is held to the keeper's −2.88% exit gate. The keeper applies its dynamic rule (lending vs staking spread, ±3pp hysteresis band) above the floor.

Verify before going live:

```bash
npm run freeze:check
```

---

## Keeper

```bash
# Live
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com \
KEEPER_WALLET_PATH=~/.config/solana/keeper.json \
npm run keeper

# Plan only — compute and log actions, send nothing
npm run keeper:dry

# Single tick then exit (cron-driven cadence)
npm run keeper:once
```

Config comes from `.env` (copy `.env.example`) or the shell; the shell wins.
`.env.example` is generated — run `npm run env:docs` to refresh it rather than
editing it by hand.

Each tick runs these 14 duties **in order**, and only `preflight` is critical —
a failure anywhere else alerts and the tick continues:

```
preflight → oracle-refresh → settle → attest-nav → margin-health → emergency
  → rebalance → harvest → post-harvest-settle → queue-drain → kamino-idle
  → queue-unwind → regime → watchdog
```

The perp duties (`rebalance`, `emergency`, `queue-unwind`, and the acting half
of `regime`) sit behind the single `KEEPER_PERP=1` interlock, which
`KEEPER_PROFILE=mainnet` sets. The bare code default is off so a keeper run
without a profile cannot trade by accident. Setting `KEEPER_PERP=0` on a
mainnet box stands the hedge down for an incident without stopping `settle`, so
deposits and withdrawals stay open — unlike `KEEPER_READ_ONLY`, which takes them
down with it. `regime` computes and logs the signal either way. `attest_nav` is
deliberately not gated — if a position exists, NAV liveness is mandatory however
it got there.

> ⚠️ `KEEPER_MODE=dry-run` does **not** currently stop `oracle-refresh` from
> sending real `update_price_feed` transactions — `readOnly` is derived only
> from the kill file, not from the run mode. Set `KEEPER_PYTH_REFRESH=0`
> alongside it until that is fixed.

### Environment variables

The full schema — 55 vars — lives in `scripts/lib/env.ts` and is mirrored into
`.env.example`. The ones that matter most:

| Variable | Default | Description |
|---|---|---|
| `SOLANA_RPC_URL` / `SOLANA_NETWORK` | none | RPC endpoint / network. Required on mainnet; the keeper refuses to start rather than guess a cluster. |
| `KEEPER_WALLET_PATH` | *(refused on mainnet)* | Keeper hot wallet. Must equal `vault.authorized_keeper` and must **not** be the admin key. |
| `KEEPER_MODE=dry-run` | `live` | Compute + log, send nothing |
| `KEEPER_MODE=simulate` | `live` | Build and simulate every action (reports CU), never send |
| `KEEPER_INTERVAL` | `300` | Seconds between ticks. Must be ≤900 on mainnet — past 30 min NAV goes `NavStale` and user paths revert. |
| `KEEPER_INTERVAL=0` | 300 | Single tick then exit |
| `KEEPER_PERP` | `0` bare, `1` under `mainnet` | Arms the perp duties. Set `0` to stand the hedge down without stopping `settle`. |
| `KEEPER_PROFILE` | none | `mainnet` (the one posture) or `devnet`. Fills any variable you have not set. |
| `KEEPER_KILL_FILE` | `.keeper-kill` | Touch it for a read-only tick; no restart needed |
| `LEND_MIN_USDC` | `50` | Don't bother lending less than this (whole USDC) |

### Vault params that shape the keeper's behavior

| Param | Effect |
|---|---|
| `funding_threshold_normal_bps` | Safety floor — EMA must clear it before a short opens |
| `min_dwell_seconds` | Minimum time between mode switches |
| `funding_max_staleness_seconds` | EMA older than this blocks opens with `FundingSignalStale` |
| `consecutive_dd_settles_required` | Drawdown trip requires N consecutive sub-threshold settles |
| `emergency_close_dd_bps` | NAV drawdown that latches `emergency_close` |
| `lst_depeg_bps` | jitoSOL/SOL depeg that auto-pauses the vault on `settle` |
| `max_nav_change_bps_per_hour` | Caps `attest_nav` deltas |
| `liquidity_buffer_bps` | Lending cranks must not breach this |

---

## Address verification

```bash
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com npm run freeze:check
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com npm run oracle:doctor
```

`init-v1.ts` also preflights every address it is about to freeze into vault
state — each must exist and be owned by the program it claims to be — so a
`DRY_RUN=1` bootstrap is itself an address check.

### Current mainnet protocol addresses

Pinned in `utils/phoenix_cpi.rs` (Phoenix) and `init-v1.ts` (all of them), and
mirrored in `scripts/.mainnet-config.json`. The two are independent address
books that agree by hand — if you change one, change the other.

| Protocol | Address |
|---|---|
| Phoenix Program | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` |
| Ember Program | `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy` |
| Phoenix Global Config | `2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ` |
| Phoenix SOL-PERP Market | `71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2` |
| Ember canonical mint (margin) | `PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A` |
| Kamino KLend Program | `KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD` |
| Kamino Main Market | `7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF` |
| Kamino USDC Reserve | `D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59` |
| Kamino USDC cToken mint | `B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D` |
| Jupiter V6 Program | `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` |
| jitoSOL mint | `J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn` |
| USDC mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| Pyth SOL/USD (pull) | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` |
| Pyth jitoSOL/USD (pull) | `AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g` |

Every one of these was verified live on mainnet by an `init-v1.ts` dry run on 2026-07-26.

---

## Pre-flight checklist

Before going live:

- [ ] Audit complete (see [docs/PRE_MAINNET_AUDIT.md](../../docs/PRE_MAINNET_AUDIT.md))
- [ ] `deploy-mainnet.sh --check` passes on the audit-locked commit
- [ ] `deploy-mainnet.sh --rehearse` run end-to-end on devnet or a local fork
- [ ] `npm run freeze:check` clean — no blockers
- [ ] `npm run oracle:doctor` shows valuation readable and the depeg guard armed
- [ ] `npm run init:dry` reviewed end-to-end
- [ ] `PHOENIX_PERP_ASSET_ID` read from the live PerpAssetMap, not guessed
      (`npm run phoenix:asset-id`) — it is frozen into vault state
- [ ] **The four guards that ship at `0` are armed**, and armed *before* the
      multisig handover — `npm run freeze:check` is the gate. Stage 4 of
      [the runbook](../../docs/MAINNET_LAUNCH_RUNBOOK.md) has the reasoning and
      the exact commands.
- [ ] Admin keypair stored in a multisig (Squads), not a hot key
- [ ] Keeper key stored in a low-balance, low-permission hot wallet
- [ ] Monitoring + alerting wired ([gitbook/for-operators/monitoring.md](../../gitbook/for-operators/monitoring.md))
- [ ] `set_pause` rehearsed on devnet — confirm instant withdrawals stay open
- [ ] `init_wind_down` rehearsed on devnet — confirm `claim_wind_down` pays pro-rata
- [ ] `transfer_admin` → `accept_admin` rehearsed on devnet

---

## Additional resources

- [Protocol Integrations Reference](../../gitbook/reference/protocols.md)
- [Mainnet Deployment Checklist](../../gitbook/deployment/mainnet-checklist.md)
- [Admin Operations](../../gitbook/for-operators/admin-ops.md) · [Keeper Bot](../../gitbook/for-operators/keeper-bot.md) · [Monitoring](../../gitbook/for-operators/monitoring.md)
