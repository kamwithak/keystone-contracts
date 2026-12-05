# ksUSD Vault — Pre-Mainnet Audit Findings

Internal review of `programs/keystone-finance/` on Phoenix, newest round first. No external audit was done.

## Round 8 (2026-08-26): Phoenix/Ember venue review pass — 2 fixed, 1 downgraded

Reviews the Phoenix surface: `utils/phoenix_cpi.rs`, the five
`place_market_order` call sites, and `enable_phoenix`.

**What holds.** Keeper gating: `open_position`, `close_position`,
`rebalance_hedge`, `reduce_position`, `add_margin` and `attest_nav` all call
`require_keeper()`. Venue config: `enable_phoenix` pins `phoenix_global_config`
by address and records `phoenix_perp_asset_id` on state. Funding is
keeper-asserted into `settle` and the EMA update is itself keeper-gated (F6), so
a permissionless cranker refreshes NAV but cannot steer the signal. Swap min-out:
the Jupiter legs snapshot balances and call `require_min_received`.

| # | Status | Sev | Title | Detail |
|---|--------|-----|-------|--------|
| PHX1 | ✅ fixed | **High** | The perp leg has no on-chain price bound, and `emergency_close` is permissionless | All five call sites take `min_base_lots_to_fill` / `min_quote_lots_to_fill` as plain caller arguments and pass them to Phoenix untouched; the program derives no bound of its own. The asymmetry is visible inside a single function: `emergency_close` floors its jitoSOL→USDC swap off the *pinned* jitoSOL/USD oracle, with a comment noting that "a malicious route + min=0 would drain the spot leg" — then hands the perp order's bounds straight through from the same untrusted caller. `emergency_close` is permissionless by design, gated only on the drawdown trip or `paused`. Once either holds, any caller may set both bounds to `0`, force the buyback at whatever the book offers, and be the resting liquidity on the other side. **Fixed:** `phoenix_cpi::assert_fill_price_within` asserts the realized fill against the pinned SOL/USD mark, banded by `max_swap_slippage_bps`, at all five call sites. It works post-trade from the position delta — Phoenix's IOC packet can carry a price limit, but expressing one needs the market's tick and quote-lot size, which the program deliberately does not read, so this takes the same shape the Drift fix did. `close_position` and `emergency_close` gained the `sol_oracle` account they lacked. Six unit tests cover it, including the zero-bound attack. |
| PHX2 | ✅ fixed | Medium | `perp_asset_map` and the arena accounts are unpinned | Neither is held on `Vault`, address-constrained in any `Accounts` struct, nor checked by `require_pinned_ancillary`. The trader, market, global config and spline all *are* pinned, so this is the one gap in an otherwise complete set. Nothing shows that Phoenix rejects a mismatched asset map for a market, and `emergency_close` lets an arbitrary caller supply these accounts. Either confirm Phoenix rejects a mismatched asset map for a given market — and record the evidence — or pin the map on `enable_phoenix` alongside `phoenix_perp_asset_id`. **Fixed:** pinned. `Vault.phoenix_perp_asset_map` is recorded at `enable_phoenix` (appended to the struct, so no existing field offset moves) and address-constrained at all five order sites. It is not derivable — it comes from Phoenix's exchange snapshot — so recording it was the only option. |
| PHX3 | ✅ downgraded | Low | `rebalance_hedge` is unclipped as it ships | `initialize` leaves `max_rebalance_clip_lots = 0` (unclipped) while `delta_band_bps` is live at 25, and the order carries no price floor, so the clip is the only bound on how far one IOC walks the book. **Downgraded by the PHX1 fix:** the clip is no longer the *only* bound — `assert_fill_price_within` now bounds the price a rebalance IOC can walk to, whatever the clip is. Setting the clip remains a launch step (runbook Stage 8, `freeze:check`), but an unset clip is no longer a price-risk hole. |

**Why PHX1 was not theoretical.** The keeper builds `emergencyClose(arenas.length,
new BN(0), new BN(0), …)` and `rebalanceHedge(arenas.length, new BN(0), new
BN(0))` — it passes zero for both min-fill bounds today. The venue's own
protection was switched off on the live path, so the only thing standing between
a thin book and a bad fill was the book itself.

**What the fix does not cover.** `assert_fill_price_within` bounds price, not
size: a partial fill still passes it, and the callers' own fill-size floors
(`PerpFillIncomplete` in `open_position`, the realized-lot readbacks elsewhere)
remain the check for that. It also trusts the pinned Pyth mark, so it inherits
the oracle's staleness bounds rather than replacing them.

## Round 7 (2026-08-10): 1 fixed — Normal mode had no NAV liveness backstop

| # | Status | Sev | Issue | Resolution |
|---|---|---|---|---|
| G4 | ✅ fixed | **High (liveness)** | In `Normal` mode `settle` deliberately does not stamp `last_nav_attest_ts` — faking freshness would let users transact at a stale mark. That makes `attest_nav` the sole writer, and nothing on-chain forced the keeper to call it. If it stopped: 30 min later `deposit`, `request_withdrawal` **and** `withdraw_instant` all reverted `NavStale` — including the buffer exit the docs promise always stays open — and because `cached_nav_usdc` was frozen the share price stopped moving, so `emergency_close`'s drawdown trigger could never arm. The vault went quiet instead of failing loudly, recoverable only by admin `set_pause` or `init_wind_down`. Latent rather than live: `open_position` is keeper-gated and the Tier-B interlocks keep the vault out of Normal — but it was armed behind exactly the flags the launch plan says to flip. | New pure `nav_attester_stalled()` + `NAV_ATTESTER_STALL_SECONDS = 7_200`. `settle`'s position-mode branch auto-pauses after 2h without an attestation and emits `NavAttesterStalled`, same commit-and-return shape as the depeg guard. The bound sits **above** the 30-min user bound so a merely-late keeper doesn't latch a pause. Pause is the recovery key, not the cure: `emergency_close` only demands a fresh NAV on its `dd_tripped && !paused` branch, so once paused the permissionless close can unwind to `Idle`, where settle's own branch refreshes NAV and stamps the timestamp, and users can exit again. Six tests: Idle/WindDown exemption (pausing them would re-brick the parked-only posture), the late-but-not-dead gap, `ts == 0` (pausing on it would hand anyone a DoS via the permissionless crank), and clock regression. |

**Batch 3 hardening (pre-audit, non-blocking):** devnet oracle stub as a compile-time feature (add `compile_error!` vs mainnet ID), `claim_wind_down` NAV-freshness gate + true snapshot + reserve sweep, tighten `attest_nav` sanity band for Phoenix, Kamino cost-basis-on-partial-unlend, Kamino ancillary-account pins, admin config floors/timelock, withdrawal-queue skip-after-timeout, seed-comment + `is_signer`-copy nits.

**On-chain verification (mainnet fork, `scripts/fork/e2e.ts`):** the rebuilt program deploys
at `E7tpCc…` and runs the money path green — `initialize` → `enable_phoenix` → `register_trader`
(real Phoenix CPI, 5,360-byte trader) → **deposit 100 USDC → 100 ksUSD at $1.00** → **$1M cap
correctly rejected** → **instant withdraw 40 ksUSD → +40 USDC at par**. Confirms the F19 boxing +
F7 pins didn't disturb setup or the money path. Harness fixes made along the way: `start-fork.sh`
`PROGRAM_ID` aligned to `E7tpCc…`, the absent Phoenix log-authority clone removed (it's an unfunded
PDA marker, passed directly), the depositor USDC fixture wired in via `--account`, and Kamino
ancillary accounts added. The Kamino parked leg (`lend_idle_usdc`) still reverts on the fork with a
Kamino-internal `RefreshReserve` `MathOverflow` — a cloned-reserve-slot vs fresh-genesis artifact,
not a program bug (unrelated to these changes); see the NOTE in `start-fork.sh`.

**Frontend:** reconciled — `keystone-frontend/src/idl/keystone_finance.json` re-synced to the built
IDL and `src/lib/constants.ts` program-id fallbacks (devnet `HvsAc157…` + mainnet `6cUZS7…`) both
repointed to the official `E7tpCc…`.

---

## Round 6 (2026-08-05): 3 fixed — fee-collection HWM, hurdle cadence, and a depeg guard that could not fire

### G3 — the jitoSOL depeg guard required a ~27% collapse, not 5%

| # | Status | Sev | Issue | Resolution |
|---|--------|-----|-------|------------|
| G3 | ✅ fixed | **High** | `check_jitosol_depeg` compared the **market** jitoSOL/SOL ratio against a fixed `1.0 − lst_depeg_bps`. But jitoSOL is a rewards-accruing LST: its fair ratio is **above** 1.0 and climbs every epoch (**1.29423** live, 2026-08-05). So `lst_depeg_bps = 500`, documented everywhere as a 5% trigger, actually required a **26.6% collapse** from fair value — and it decayed with accrual: 31.4% after a year, 40.1% after three. The guard could not have fired on the liquidity depeg it exists to catch, and it is load-bearing in the risk narrative (`settle` auto-pause, `open_position` hard-fail). | Measure the discount against the **redemption rate** instead of 1.0. The rate is read directly from the **Jito stake pool** (`Jito4APy…`, `total_lamports / pool_token_supply`, offsets 258/266) rather than Pyth's `Crypto.JITOSOL/SOL.RR` feed — that feed exists in Hermes but has **no sponsored on-chain account**, and `settle` is permissionless so it cannot require callers to post a price update. Verified live: the pool read (1.294228268) matches Pyth's RR feed (1.294228) to 9 dp. Decision logic extracted to a pure `is_depegged()` with 6 tests, including one that reproduces the old baseline and shows it stays silent through a 20% depeg. |

**Related finding, no code change.** The Pyth jitoSOL/USD feed the vault marks NAV
with is `asset_type: "Crypto"` — a **market** feed, not a redemption rate (Pyth
labels those `Crypto Redemption Rate`, and publishes a separate `JITOSOL/SOL` one).
So a liquidity discount hits NAV and the share price immediately. Docs claimed the
opposite ("marks at the stake-pool rate: depeg hits NAV only on realized sales") and
have been corrected. The behaviour is right — marking at market stops early redeemers
exiting at an inflated price — only the description was wrong.

---

## Round 6 (2026-08-05): 1 fixed — HWM re-anchoring double-charged a recovery

Found while reviewing the fee-hurdle change. **Pre-existing, not caused by the hurdle.**

| # | Status | Sev | Issue | Resolution |
|---|--------|-----|-------|------------|
| G1 | ✅ fixed | **High** | `collect_fees` re-anchored the HWM to the post-collection gross price (`hwm = gross_share_price_1e9()`). That is right when collecting at a high, but `pending_perf_fees_usdc` **survives a drawdown** — only collection zeroes it — so collecting during a dip dropped the HWM to the bottom of the dip and re-charged the whole recovery. A 1.00 → 1.10 → 1.00 → 1.10 path charged **20.0 then 20.2 USDC per 1,000**: the holder paid twice for one appreciation. This contradicts the documented guarantee that a dip and recovery costs nothing on the recovery, and it rewarded an admin for collecting at lows. It also silently discarded the fee hurdle's accumulated benchmark. | Step the HWM **down by the per-share payout** instead of re-anchoring it: `hwm -= perf_fee_usdc × 1e9 / total_shares`. Identical behaviour when collecting at a high; preserves the gap otherwise. Uses the **full** fee, not `admin_share` — `gross_effective_nav` also nets out `reserve_fund_usdc`, so both halves lower the gross price (the same reserve-skim subtlety as F2). Four regression tests in `vault_tests.rs`: collect-at-a-high leaves price == HWM, a dip+recovery is not re-charged, the hurdle gap survives collection, and the HWM never rises on collection. |

| # | Status | Sev | Issue | Resolution |
|---|--------|-----|-------|------------|
| G2 | ✅ fixed | Med | The hurdle ratchet's value depended on **how often anyone cranked `settle`**, which is permissionless. The growth term truncates to whole 1e9-scale units, so a short interval discarded a large fraction of its own increment. Measured over a year at a 4% hurdle: **1s cadence delivered 78.8% of the intended ratchet, 10s 97.3%, 1min 101.4%, 1hr+ 102.0%.** Under-delivering the hurdle *increases* fees, so a fast crank was holder-adverse — and an aggressive keeper cadence would have quietly cost holders up to ~84 bps of the 400 bps hurdle. | New `HURDLE_MIN_ACCRUAL_SECONDS = 3_600`: below an hour of unratcheted time the hurdle clock is **held back** rather than advanced, so the interval banks instead of truncating away. Every cadence from 1s to 1 day now delivers an identical ratchet (102.02% of simple interest; the 2% is compounding, which is holder-favourable and the more defensible reading of a benchmark). Side benefit: a clock regression can no longer drag the anchor backwards. Three tests, including one that sweeps cadences and asserts they agree within 3%. |

**Residual, accepted.** The remaining 2% overshoot is compound-vs-simple interest on
the benchmark. It is holder-favourable, bounded by `MAX_HURDLE_GAP_BPS`, and identical
across crank rates, so it is left as-is.

---

## Round 5 (Phoenix-era full re-review, 2026-07-26): 8 fixed + 1 stack-frame fix

A fresh full-program re-review (money path, strategy/NAV, CPI helpers, admin/lending/
wind-down) after the Phoenix/Ember port. The core deposit/withdraw path came back clean
(bootstrap guard, rounding-favours-vault, checked math, CEI, NAV-staleness gates,
price-at-process haircut, strict-FIFO queue, pinned destinations all intact). What it
surfaced was a cluster of share-price accounting bugs in admin paths, two griefing vectors
on the permissionless `settle` crank, and defense-in-depth gaps. All Batch-1 items below are
**fixed in code and unit-tested** (`programs/keystone-finance/src/state/vault/vault_tests.rs`,
`cargo test` green); build is clean with **zero** SBF stack-frame overflows.

| # | Status | Sev | Issue | Resolution |
|---|--------|-----|-------|------------|
| F1 | ✅ fixed | Med | `pay_from_reserve` did `cached_nav += amount` on top of a same-vault reserve→main ATA move (both already inside `cached_nav`), inflating `effective_nav` by 2× the amount → share-price inflation exploitable via `withdraw_instant` in Normal mode. | Dropped the `cached_nav += amount`. Decrementing `reserve_fund_usdc` alone raises `effective_nav` by exactly `amount`. |
| F2 | ✅ fixed | Low | `collect_fees` decremented `cached_nav` by the full `perf_fee_usdc`, but only `admin_share` actually leaves the vault (reserve skim moves to the reserve ATA, still in `cached_nav`) → transient share-price understatement. | Decrement `cached_nav` by `admin_share` only. |
| F3 | ✅ fixed | Med | `collect_fees` charged the perf fee as `(price − HWM) × total_shares` at call time, using a share count that grew with deposits landing above the HWM → new depositors over-charged on gains that predated them. | **Full crystallization:** new `Vault::accrue_perf_fees` reserves the fee incrementally on every price change (`settle`, `attest_nav`, and before minting in `deposit`) into `pending_perf_fees_usdc`, which is excluded from `effective_nav`. `collect_fees` pays out the accrued amount; collection is now share-price-neutral. Unit-tested: a depositor entering above the HWM is not charged on prior gains. |
| F4 | ✅ fixed | Med | `reset_peak` re-anchored the drawdown peak to the current (lower) price + zeroed the consecutive-settle counter with no restriction → admin could indefinitely suppress the permissionless emergency-close breaker. | Only allowed when `current_price ≥ peak` (genuine full recovery). |
| F5 | ✅ fixed | Med | Permissionless `settle` treated ANY oracle error (staleness / wide confidence, routine in volatility) as a depeg and latched a global pause → anyone could halt deposits + instant withdrawals. | New `oracle::check_jitosol_depeg` returns `Ok(bool)` for genuine depeg vs `Err` for unreadable oracle; `settle` auto-pauses only on a true depeg, skips the guard on transient oracle noise. |
| F6 | ✅ fixed | Med | Permissionless `settle` applied a caller-supplied funding value (bounded only ±1000%) to the on-chain EMA that gates `open_position`; the bootstrap call seeded it outright → funding-signal steering. | Only the authorized keeper's value is applied to the EMA (NAV/depeg crank stays permissionless); sanity bound tightened to ±500%. |
| F7 | ✅ fixed | Med | `open/close_position` + permissionless `emergency_close` passed `ember_state`/`ember_vault`/`global_vault`/`spline_collection`/`phoenix_log_authority` as bare `UncheckedAccount`s — fund-custody safety rested on Phoenix/Ember re-deriving their own PDAs. | New `phoenix_cpi::require_pinned_ancillary` re-derives + pins all five (using the vault-pinned `canonical_mint`/`market` + hardcoded log authority) before any CPI in all three handlers. (Kamino ancillary pins deferred to Batch 3 — reserve is pinned and KLend cross-validates the rest.) |
| F8 | ✅ fixed | Med | Jupiter swap only floored the destination received; nothing capped the source spent (`amount_in` is in keeper `swap_data`) → a compromised keeper could over-convert the buffer on `open_position`'s partial USDC→jitoSOL swap. | Snapshot the USDC ATA and `require!(usdc_spent ≤ swap_usdc)`. (close/emergency swap the whole jitoSOL balance, already bounded by their full-value destination floor.) |
| F19 | ✅ fixed | Med (reliability) | `try_accounts` for `Deposit`/`WithdrawInstant`/`ProcessWithdrawal`/`ClaimWindDown` overflowed the SBF 4096-byte stack frame ("may cause undefined behavior") — pre-existing, on the money path. | `Box`ed the `Account`/`Mint`/`TokenAccount` fields in all four structs (moves them to the heap). Build now reports **zero** frame overflows. |

- **F9** — ✅ **fixed (2026-08-26), as PHX1.** Perp reduce-only closes (especially the
  permissionless `emergency_close`) had no oracle-derived fill floor, asymmetric with
  the Jupiter leg which did. It was deferred while the Phoenix
  trader layout was unverified — wiring a bound against unconfirmed offsets would have
  been fake security — and a live fill confirmed the layout, so it became buildable.
  Closed by `phoenix_cpi::assert_fill_price_within`, which bands the realized fill
  against the pinned SOL/USD mark by `max_swap_slippage_bps` at all five order sites;
  `close_position` and `emergency_close` gained the `sol_oracle` account they lacked.
  See **Round 8 / PHX1** at the top of this document for the full write-up.
- **F10** — ✅ **fixed (2026-08-10).** `open_position` recorded the *requested* short, not the realized fill, so a thin-book partial fill left the vault believing it was hedged against a jitoSOL leg it had bought in full — a silent naked long in the only mode carrying price risk — and an overstated `position_base_amount`, which both `close_position` and `emergency_close` size their reduce-only order from, so the unwind would ask for lots that never opened. Now snapshots `read_trader_base_lots` **before and after** the order and requires `before − after >= perp_short_base_lots`, all-or-nothing (new `PerpFillIncomplete`); a partial fill reverts the whole transaction, unwinding the jitoSOL swap and the posted margin with it. `position_base_amount` now records the realized ending position. The **delta** is asserted rather than the ending balance — an ending-balance check would read residue from a prior cycle as this order's fill and pass on a zero fill. `min_base_lots_to_fill` is keeper-supplied and may legitimately be 0, so this is the backstop that doesn't depend on the keeper getting that argument right.

---
