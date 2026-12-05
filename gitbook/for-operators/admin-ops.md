# Admin Operations

Admin-only instructions on the ksUSD vault. All signed by the `vault.admin` keypair (or successor after `transfer_admin` + `accept_admin`).

> Source: [the admin instructions](https://github.com/kamwithak/keystone-contracts/blob/main/programs/keystone-finance/src/instructions/admin.rs) · [wind-down](https://github.com/kamwithak/keystone-contracts/blob/main/programs/keystone-finance/src/instructions/init_wind_down.rs) · [lending setup](https://github.com/kamwithak/keystone-contracts/blob/main/programs/keystone-finance/src/instructions/enable_lending.rs) · [oracle setup](https://github.com/kamwithak/keystone-contracts/blob/main/programs/keystone-finance/src/instructions/set_oracles.rs)

---

## One-time setup

| Instruction | When |
|---|---|
| `initialize(params)` | First deploy. Creates the vault PDA, ksUSD mint, vault USDC ATA. |
| `enable_phoenix(perp_asset_id)` | After init, before opening any perp position. Pins the Phoenix trader, market and SOL-PERP asset id (0). |
| `enable_lending()` | After init, before any `lend_idle_usdc`. Pins the Kamino USDC reserve + the vault's cToken ATA. |
| `set_oracles()` | After init, before strategy paths that read SOL/USD or jitoSOL/USD. |

---

## `set_pause(paused: bool)`

- Halts new deposits and new positions
- Instant withdrawals and `claim_wind_down` stay open by design, so depositors can always exit
- Cannot un-pause while `position_mode == WindDown` (reverts with `WindDownActive`)

**When to use:**
- Pre-audit incident response
- Investigating an oracle / venue anomaly
- During an admin handover (briefly, to flush in-flight state)

```ts
await program.methods.setPause(true).accountsStrict({
  vault: vaultPda,
  admin: adminWallet.publicKey,
}).rpc();
```

Emits `PauseToggled`.

---

## `update_params(args)`

- Adjust risk parameters in place
- Each field on `UpdateParamsArgs` is `Option<T>`; only the fields you pass get written

| Field | Bounds |
|---|---|
| `liquidity_buffer_bps` | 0–5_000 (≤ 50% of NAV) |
| `funding_threshold_normal_bps` | i32; expected positive |
| `perf_fee_bps` | 0–5_000 (≤ 50%) |
| `min_dwell_seconds` | 0–`u32::MAX` |
| `max_swap_slippage_bps` | 0–1_000 (≤ 10%) |
| `emergency_close_dd_bps` | 0–10_000 |
| `deposit_cap_usdc` | `u64::MAX` = uncapped, `0` = pause new deposits, else USDC base units |
| `authorized_keeper` | Pubkey; **exact match required**. `Pubkey::default()` (the post-init state) blocks all keeper-gated ix until admin sets a real key |
| `min_request_shares` | u64 |
| `max_pending_queue_usdc` | `u64::MAX` = disabled |
| `max_nav_change_bps_per_hour` | 0–10_000 |
| `funding_max_staleness_seconds` | u32 |
| `consecutive_dd_settles_required` | ≥ 1 |

- Invalid bounds → `InvalidParams`
- Mints, admin, oracles, Phoenix / Kamino refs are **immutable** through this instruction, set once at `initialize` / `enable_*` / `set_oracles`

```ts
await program.methods.updateParams({
  liquidityBufferBps: 800,            // tighten buffer to 8%
  emergencyCloseDdBps: 400,           // tighten drawdown guard to 4%
  // omit other fields to leave them unchanged
}).accountsStrict({
  vault: vaultPda,
  admin: adminWallet.publicKey,
}).rpc();
```

---

## `transfer_admin(new_admin)` + `accept_admin()`

Two-step admin handover:

- **Step 1**: records `new_admin` as a pending successor (signed by current admin)
- **Step 2**: finalizes (signed by the new admin)
- Prevents accidentally transferring to a dead key

**Target end-state:** a multisig (Squads / similar) once mainnet is live.

```ts
// Step 1 — current admin proposes
await program.methods.transferAdmin(squadsMultisig).accountsStrict({
  vault: vaultPda,
  admin: currentAdmin.publicKey,
}).rpc();

// Step 2 — new admin accepts
await program.methods.acceptAdmin().accountsStrict({
  vault: vaultPda,
  newAdmin: squadsMultisig,
}).rpc();
```

Errors: `NoPendingAdmin` (step 2 called without a pending), `NotPendingAdmin` (step 2 signer mismatch).

---

## `collect_fees()`

- Pays the performance fee in USDC (no dilutive share mint)
- Only callable when `position_mode == Idle` (Parked) and not paused. Fees accrue continuously; collection only moves USDC that is already set aside
- See [Fees](../reference/fees.md) for the math

- Fee → `admin_usdc_account`
- HWM drops by exactly the per-share payout, so the share price does not move at collection

**When to call:**
- On a regular cadence (monthly is conventional; weekly is fine)
- Before any planned parameter change that affects share-price computation
- Before mainnet upgrade events (clean accounting boundary)

```ts
await program.methods.collectFees().accountsStrict({
  vault: vaultPda,
  vaultUsdcAccount: vaultUsdcAta,
  adminUsdcAccount: adminUsdcAta,
  admin: adminWallet.publicKey,
  tokenProgram: TOKEN_PROGRAM_ID,
}).rpc();
```

A no-op when nothing has accrued (`pending_perf_fees_usdc == 0`). Emits `FeesCollected`.

---

## `reset_peak()`

- Re-anchors `peak_share_price_1e9` to the current share price and resets `consecutive_dd_settles_observed`
- Use after a legitimate recovery; it prevents a stale peak from keeping the drawdown guard armed against routine volatility

```ts
await program.methods.resetPeak().accountsStrict({
  vault: vaultPda,
  admin: adminWallet.publicKey,
}).rpc();
```

Emits `PeakReset`.

---


## `init_wind_down()`

Terminal mode switch. Sets `position_mode = WindDown` and pauses the vault. After this:

- `deposit` reverts (`WindDownActive`)
- Strategy `open_*` reverts (`WindDownActive`)
- Existing positions must be closed via `close_position` / `emergency_close`
- Users redeem pro-rata via `claim_wind_down(shares)` against the vault's idle USDC

Cannot be undone via `set_pause(false)`.

### Both preconditions, and why they are enforced

`init_wind_down` requires `position_mode == Idle` **and** `usdc_lent_kamino == 0`
(`WindDownRequiresUnlent`). The lending one matters
because `claim_wind_down` pays out of the vault's USDC ATA but sizes each payout
off `effective_nav_usdc()`, which counts the Kamino basis, so entering with USDC
lent would make the lent fraction permanently unclaimable. `unlend_usdc` is
keeper-only, and WindDown is exactly when the keeper stands down, so nothing
would be left that could recover it.

So run the drain first, and wait for it to finish:

```bash
KEEPER_DRAIN_LENDING=1 npm run keeper      # redeems everything, lends nothing
npm run keeper:status                      # until both lent figures read 0
```

Then close any position, then `init_wind_down`.

```ts
await program.methods.initWindDown().accountsStrict({
  vault: vaultPda,
  admin: adminWallet.publicKey,
}).rpc();
```

Emits `WindDownInitiated`.

---

## Operational checklist

| Cadence | Action |
|---|---|
| **Daily** | Verify `cached_nav_usdc` against on-chain Phoenix / Kamino reads (off-chain script). |
| **Weekly** | `collect_fees` if share price has crossed HWM. Refresh keeper bot keys if rotated. |
| **Monthly** | Review `peak_share_price_1e9` vs. live share price; `reset_peak` if a stale peak is dragging the drawdown guard. |
| **On incident** | `set_pause(true)`, investigate, then either resolve and unpause or invoke `emergency_close`. |
| **On admin rotation** | `transfer_admin` + `accept_admin` (two transactions). |
| **On legitimate retirement** | `KEEPER_DRAIN_LENDING=1` until both lent figures read 0, close any open position, `init_wind_down`, broadcast `claim_wind_down` instructions to depositors. |

---

## Related

- [Keeper bot](./keeper-bot.md) — non-admin strategy operations
- [Monitoring](./monitoring.md) — what to watch
- [Errors](../for-developers/errors.md) — what reverts look like
- [Fees](../reference/fees.md) — `collect_fees` math
