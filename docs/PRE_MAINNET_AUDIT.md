# ksUSD Vault — Pre-Mainnet Audit Findings

Internal audit of `programs/keystone-finance/`. **64 original findings plus 14 doc-promise / red-flag items from the post-audit sweep** — grouped by theme.

> **Scope note (venue).** Findings 1–64 below were made against the implementation whose perp CPI was built on **Drift** (`utils/drift_cpi.rs`, `enable_drift`, Drift PerpMarket offsets). v1's hedge venue is **Phoenix Perps** (USDC margin via Ember), and that port replaces the Drift perp leg. The Drift references are left intact because they document real findings against the code as reviewed — they are not stale narrative. **The Phoenix leg has its own pass: Round 8, at the top.**

## Round 8 (2026-08-26): Phoenix/Ember venue review pass — 2 fixed, 1 downgraded

The pass the scope note above owed. It asks, for each Drift-era perp finding,
whether the Phoenix implementation answers it — and reviews the Phoenix-specific
surface (`utils/phoenix_cpi.rs`, the five `place_market_order` call sites,
`enable_phoenix`).

**Carried over cleanly.** `#38` keeper gating holds: `open_position`,
`close_position`, `rebalance_hedge`, `reduce_position`, `add_margin` and
`attest_nav` all call `require_keeper()`. `#40` (venue-config validation) is
answered by `enable_phoenix` pinning `phoenix_global_config` by address and
recording `phoenix_perp_asset_id` on state. `#29` (funding precision) is moot —
funding is now keeper-asserted into `settle` and the EMA update is itself
keeper-gated (F6), so a permissionless cranker refreshes NAV but cannot steer the
signal. `#30`/`#32` (swap min-out) hold: the Jupiter legs snapshot balances and
call `require_min_received`.

| # | Status | Sev | Title | Detail |
|---|--------|-----|-------|--------|
| PHX1 | ✅ fixed | **High** | The perp leg has no on-chain price bound, and `emergency_close` is permissionless | Drift finding `#28` was closed by `assert_fill_price_within()`, asserting the realized fill against a keeper-asserted oracle price. **The Phoenix port has no successor.** All five call sites take `min_base_lots_to_fill` / `min_quote_lots_to_fill` as plain caller arguments and pass them to Phoenix untouched; the program derives no bound of its own. The asymmetry is visible inside a single function: `emergency_close` floors its jitoSOL→USDC swap off the *pinned* jitoSOL/USD oracle, with a comment noting that "a malicious route + min=0 would drain the spot leg" — then hands the perp order's bounds straight through from the same untrusted caller. `emergency_close` is permissionless by design, gated only on the drawdown trip or `paused`. Once either holds, any caller may set both bounds to `0`, force the buyback at whatever the book offers, and be the resting liquidity on the other side. This is internal-audit **M2** (emergency perp buyback spread capture) and **M3** (fill-price-vs-oracle assertion), both deferred pending a verified trader layout — that layout is now confirmed by a live fill, so both are buildable. **Fixed:** `phoenix_cpi::assert_fill_price_within` asserts the realized fill against the pinned SOL/USD mark, banded by `max_swap_slippage_bps`, at all five call sites. It works post-trade from the position delta — Phoenix's IOC packet can carry a price limit, but expressing one needs the market's tick and quote-lot size, which the program deliberately does not read, so this takes the same shape the Drift fix did. `close_position` and `emergency_close` gained the `sol_oracle` account they lacked. Six unit tests cover it, including the zero-bound attack. |
| PHX2 | ✅ fixed | Medium | `perp_asset_map` and the arena accounts are unpinned | Neither is held on `Vault`, address-constrained in any `Accounts` struct, nor checked by `require_pinned_ancillary`. The trader, market, global config and spline all *are* pinned, so this is the one gap in an otherwise complete set. Drift's analogue (`#36`) was accepted as **Low** on the specific reasoning that Drift's market stores its own quote-vault pubkey and rejects mismatches internally. No equivalent has been established for Phoenix, and `emergency_close` lets an arbitrary caller supply these accounts. Either confirm Phoenix rejects a mismatched asset map for a given market — and record the evidence — or pin the map on `enable_phoenix` alongside `phoenix_perp_asset_id`. **Fixed:** pinned. `Vault.phoenix_perp_asset_map` is recorded at `enable_phoenix` (appended to the struct, so no existing field offset moves) and address-constrained at all five order sites. It is not derivable — it comes from Phoenix's exchange snapshot — so recording it was the only option. |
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

## Round 6 (2026-08-05): 3 fixed — fee-collection HWM, hurdle cadence, and a depeg guard that could not fire

> Note on scope: `increase_position` and `remove_margin` were later **removed from
> the program** (commit `68acf21`), so the commit map below describes work that is
> partly no longer in the audit surface. `add_margin` remains.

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

## Reading the history: commit map for `26ccddc..ef8a0bc` (2026-08-04 → 08-05)

> **Why this section exists.** Most commits in this window are titled `wip: auto-commit`
> by an automated hook, so `git log` does not tell you what changed. This maps them.
> The history is intact and was deliberately *not* rewritten; tag
> `backup-pre-rebase-2026-08-05` also pins the end state.
>
> Everything below is **new since Round 5** and has not been through a review pass.

**Program changes in this window — the review scope.**

| Area | Where | What to look at |
|---|---|---|
| `add_margin` | `instructions/add_margin.rs` | New keeper-gated instruction that moves USDC margin **to** the Phoenix trader without touching position size. Guards: `require_pinned_ancillary`, the liquidity-buffer floor, and a `MAX_MARGIN_FRACTION_OF_NAV` ceiling (margin ≤ half of effective NAV, new error `MarginExceedsCap`). It accumulates `usdc_margin_posted` where `open_position` assigns it. Worth checking against `attest_nav`: posted margin widens that instruction's oracle ceiling via `margin_envelope = usdc_margin_posted * 2`. |
| **Scope cut — no counterpart instruction** | `lib.rs` (scope rule), git history | `remove_margin` and `increase_position` were implemented in this window and then **deleted**, so margin is one-directional: it moves onto the venue to defend the position and returns only through `close_position`, which withdraws it in full. The relevant review question is whether any *other* path can reduce collateral on a live short — we believe none can. Both are recoverable from git if the decision is revisited. |
| Performance-fee hurdle | `state/vault.rs` (`accrue_perf_fees`) | `accrue_perf_fees` now takes `now` and ratchets `hwm_share_price_1e9` at `hurdle_apr_bps`/yr before comparing. Guards worth checking: the ratchet is skipped when `total_shares == 0` or `last_fee_accrual_ts == 0` (the zero-filled-field hazard), it cannot run backwards on a clock regression, and `MAX_HURDLE_GAP_BPS` caps how far the benchmark may sit above the share price. New fields taken from `_reserved`, so `Vault::SIZE` is unchanged. |
| Fee-accrual ordering | `instructions/admin.rs` | `update_params` now calls `accrue_perf_fees` at the **old** parameters before changing `perf_fee_bps` or `hurdle_apr_bps`. Without this, a new rate applied retroactively to the whole period since the last accrual. |
| Caller signature change | `settle.rs`, `attest_nav.rs`, `deposit.rs`, `admin.rs` | All four now pass a timestamp to `accrue_perf_fees`. |

**Commit map.**

| Commit | Substance |
|---|---|
| `8e90074` | **Margin management, first cut.** New `add_margin.rs` + `remove_margin.rs` (the latter since deleted); `MarginExceedsCap`; registered in `mod.rs`/`lib.rs`; IDL regenerated. Keeper: new `margin-health` duty, `planMarginTopUp` in `policy.ts`, `KEEPER_AUTO_MARGIN`, tests in `margin-health.test.ts`. |
| `704f892` | Capacity docs re-cut; refreshed Binance funding CSV. |
| `8746dd7`, `cb0455c`, `4491c96`, `d4feab3`, `33dccd4` | Roadmap prose iterations. **Docs only.** |
| `2ab565c` | **Phoenix account resolution.** New `scripts/lib/phoenix.ts` resolves arena accounts from the REST snapshot; `capacity.ts` refactored onto it; `remove_margin.rs` fix. |
| `d287e9d` | **Largest program commit.** New `increase_position.rs` (since deleted — see the scope cut above); the fee hurdle introduced in `vault.rs` with all four callers updated; `initialize.rs` param; IDL; developer docs. |
| `48935e9` | **Hurdle gap cap + measure-at-deploy.** `MAX_HURDLE_GAP_BPS` and its tests; `init-v1.ts` measures the live Kamino rate and refuses to initialise on mainnet without it; keeper watchdog drift check. |
| `5a39d41` | **`update_params` accrual-ordering fix**; the hurdle modelled in `backtest-v2-daily.ts`. |
| `90a51de` | **Capacity math made hurdle-aware** — `dilutionBreakeven` / `blendedNetApy`, `capacity.ts` reporting, `capacity.test.ts` rewritten. |
| `45c6745`, `10eca8e`, `9db62e3`, `bbf3695`, `2783cfd`, `ef8a0bc` | Docs and PDFs: hurdle explainer, staking-first narrative, near-zero price-risk language, refreshed venue figures. **No program changes.** |

**Two things an auditor should know about the parameters, not just the code.**

1. `hurdle_apr_bps` is a stored constant standing in for the USDC lending rate. It was set
   to 350 against a 3.50% measurement and the rate was 4.22% four days later. `init-v1.ts`
   therefore measures it at deploy; the `400` in `initialize.rs` is a test-only fallback.
2. `min_margin_bps = 900` (~10× leverage) is only defensible **because the keeper actively
   tops margin up**. Measured over 730 days of SOL, a 9% intraday move, which exhausts a ~10× short's
   entry margin, came on 27 of them (a 5% move, which eats about half of it, on 139), and `emergency_close` cannot see it because NAV does not
   fall in a hedged rally. If auto-margin is off or the keeper is down, the leverage policy
   should be revisited. See `gitbook/strategies/volatility-risk-management.md`.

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
| F19 | ✅ fixed | Med (reliability) | `try_accounts` for `Deposit`/`WithdrawInstant`/`ProcessWithdrawal`/`ClaimWindDown`/`PayFromReserve` overflowed the SBF 4096-byte stack frame ("may cause undefined behavior") — pre-existing, on the money path. | `Box`ed the `Account`/`Mint`/`TokenAccount` fields in all five structs (moves them to the heap). Build now reports **zero** frame overflows. |

- **F9** — ✅ **fixed (2026-08-26), as PHX1.** Perp reduce-only closes (especially the
  permissionless `emergency_close`) had no oracle-derived fill floor, asymmetric with
  the Jupiter leg which did. It was deferred as internal-audit M2/M3 while the Phoenix
  trader layout was unverified — wiring a bound against unconfirmed offsets would have
  been fake security — and a live fill confirmed the layout, so it became buildable.
  Closed by `phoenix_cpi::assert_fill_price_within`, which bands the realized fill
  against the pinned SOL/USD mark by `max_swap_slippage_bps` at all five order sites;
  `close_position` and `emergency_close` gained the `sol_oracle` account they lacked.
  See **Round 8 / PHX1** at the top of this document for the full write-up.
- **F10** — ✅ **fixed (2026-08-10).** `open_position` recorded the *requested* short, not the realized fill, so a thin-book partial fill left the vault believing it was hedged against a jitoSOL leg it had bought in full — a silent naked long in the only mode carrying price risk — and an overstated `position_base_amount`, which both `close_position` and `emergency_close` size their reduce-only order from, so the unwind would ask for lots that never opened. Now snapshots `read_trader_base_lots` **before and after** the order and requires `before − after >= perp_short_base_lots`, all-or-nothing (new `PerpFillIncomplete`); a partial fill reverts the whole transaction, unwinding the jitoSOL swap and the posted margin with it. `position_base_amount` now records the realized ending position. The **delta** is asserted rather than the ending balance — an ending-balance check would read residue from a prior cycle as this order's fill and pass on a zero fill. `min_base_lots_to_fill` is keeper-supplied and may legitimately be 0, so this is the backstop that doesn't depend on the keeper getting that argument right.

---

## Round 7 (2026-08-10): 1 fixed — Normal mode had no NAV liveness backstop

| # | Status | Sev | Issue | Resolution |
|---|---|---|---|---|
| G4 | ✅ fixed | **High (liveness)** | In `Normal` mode `settle` deliberately does not stamp `last_nav_attest_ts` — faking freshness would let users transact at a stale mark, the drain M1 closed on the paused path. That makes `attest_nav` the sole writer, and nothing on-chain forced the keeper to call it. If it stopped: 30 min later `deposit`, `request_withdrawal` **and** `withdraw_instant` all reverted `NavStale` — including the buffer exit the docs promise always stays open — and because `cached_nav_usdc` was frozen the share price stopped moving, so `emergency_close`'s drawdown trigger could never arm. The vault went quiet instead of failing loudly, recoverable only by admin `set_pause` or `init_wind_down`. Structurally identical to **F9 (Round 2, Critical/liveness)** with the modes swapped. Latent rather than live: `open_position` is keeper-gated and the Tier-B interlocks keep the vault out of Normal — but it was armed behind exactly the flags the launch plan says to flip. | New pure `nav_attester_stalled()` + `NAV_ATTESTER_STALL_SECONDS = 7_200`. `settle`'s position-mode branch auto-pauses after 2h without an attestation and emits `NavAttesterStalled`, same commit-and-return shape as the depeg guard. The bound sits **above** the 30-min user bound so a merely-late keeper doesn't latch a pause. Pause is the recovery key, not the cure: `emergency_close` only demands a fresh NAV on its `dd_tripped && !paused` branch, so once paused the permissionless close can unwind to `Idle`, where settle's own branch refreshes NAV and stamps the timestamp, and users can exit again. Six tests: Idle/WindDown exemption (pausing them would re-brick the parked-only posture, F9 again), the late-but-not-dead gap, `ts == 0` (pausing on it would hand anyone a DoS via the permissionless crank), and clock regression. |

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

## Round 3 (final pre-ship sweep): 1 critical + 4 mediums + 1 operational gap

Independent re-audit caught 1 real critical bug (reserve cToken pool leak) plus a stale bootstrap script. All resolved.

| # | Status | Sev | Issue | Resolution |
|---|--------|-----|-------|------------|
| C1 | ✅ fixed | **Critical** | Shared cToken ATA: `lend_idle_usdc` / `lend_reserve` both wrote to one cToken account, but cost basis tracked separately → `unlend_*` could burn cTokens funded by the other bucket, breaking `pay_from_reserve` precondition. | `enable_lending` now creates TWO distinct cToken token accounts: vault-side uses the canonical ATA (`ATA(cToken_mint, vault_pda)`); reserve-side uses a PDA-derived token account seeded `["reserve_collateral", vault]`. Physically separated balances → no cross-bucket leak. `pay_from_reserve` also gains explicit `reserve_usdc_account.amount >= amount` precheck. |
| M1 | ✅ fixed | Medium | `settle` `address = vault.sol_oracle` constraint was satisfied by passing System Program before `set_oracles` ran — confusing bootstrap. | `settle` handler now `require!(vault.drift_initialized && vault.oracles_initialized)`. Bootstrap order is explicit: `initialize` → `enable_drift` → `set_oracles` → first `settle`. |
| M2 | ✅ fixed | Medium | `settle` only bumped `funding_smooth_last_ts` on successful funding parse. A first-call parse failure left `last_ts == 0` forever, permanently bricking `open_position` / `open_reverse` via the staleness gate. | When parse fails AND `last_ts == 0`, bump `last_ts = now`. Self-heals on the next successful settle. |
| M3 | ✅ fixed | Medium | `attest_nav` `collateral_envelope = perp_notional × 1.5` was too tight for Drift's ~10x cross-margin leverage. Keepers at high leverage would hit the oracle sanity bound. | Bumped to `× 10` (matches Drift max SOL-PERP leverage). |
| L1 | ✅ fixed | Low | Missing events on `lend_idle_usdc`, `unlend_usdc`, `lend_reserve`, `unlend_reserve`, `set_oracles`, `init_wind_down`, `pay_from_reserve`, `reset_peak`, `enable_lending`. | All 9 events added. Off-chain accounting no longer has to parse `msg!` strings. |
| L2 | ✅ documented | Low | `emergency_close` (Reverse path) leaves `usdc_collateral_kamino` / `jitosol_borrowed_kamino` populated; `close_reverse` must follow to actually unwind Kamino. | Docstring now flags this as **OPERATIONAL REQUIREMENT** with explicit warning. |
| H-Ops | ✅ fixed | High (ops) | `scripts/mainnet/init.neutral.ts` was stale (pre-pivot dual-vault API). | New `scripts/mainnet/v1.0-bootstrap.ts` walks `initialize → enable_drift → set_oracles → enable_reverse → enable_lending → update_params(authorized_keeper)` idempotently. Each step checks vault state first and skips if done. Prints final state. Dry-run flag. |

### Round 3 funding-EMA hardening

Also tightened EMA math in `settle.rs` from saturating-mul i64 to explicit `checked_add` / `checked_sub` / `checked_mul` / `checked_div` on i128 — silences the linter and surfaces any future overflow loudly. Tau constant inlined as `604_800` (clearer than `7 * 24 * 60 * 60`).

---

## Round 2 (post-audit sweep): closing the docs/code gap

5 doc-promise gaps + 9 newly-found red flags from the sweep. All now resolved.

### Doc-promise gaps (vs https://docs.keystonefi.xyz/)

| # | Status | Sev | Promise | Resolution |
|---|--------|-----|---------|------------|
| **F9** | ✅ fixed | **Critical (liveness)** | `settle` required `vault.phoenix_initialized`, but `init-v1.ts` then carried a `SKIP_PHOENIX=1` posture that left it false. Every `settle` reverted with `InvalidParams`; `settle` is the only writer of `last_nav_attest_ts` while Idle; so `deposit` / `request_withdrawal` / `withdraw_instant` all began reverting with `NavStale` 30 min after init — a parked-only vault bricked itself for users. | Requirement removed: nothing in settle's Idle path touches Phoenix (NAV reads idle + reserve + Kamino basis; the depeg guard reads the oracles), and `open_position` separately requires `phoenix_initialized`, so a position cannot exist without it. Proven by `tests/fork/01-parked-only.test.ts` — full init → settle → deposit → withdraw journey with `phoenix_initialized = false`. |
| **F10** | ✅ fixed | High | Nothing bounded LEVERAGE on `open_position`. `max_position_base_lots` caps absolute size, but the only constraint on `margin_usdc` was `margin_usdc <= usdc_amount`, so a buggy or compromised keeper could post ~1% margin against a full-size short. The effective ceiling was Phoenix's own 15× — a core solvency parameter living at the venue, not in our config. | New `Vault::min_margin_bps` (u16, taken from `_reserved` so the account size is unchanged at 872 B). `open_position` requires `margin_usdc >= ceil(usdc_amount × min_margin_bps / 1e4)`; since the short is sized delta-neutral against the `usdc_amount − margin` spot leg, this bounds leverage at `(1e4 − bps)/bps`. Default 900 bps ⇒ ≤ ~10.1×. Settable via `initialize` and `update_params`, both bounded to `0 or 100..=10_000`. Residual (documented): binds margin to deployed capital, not to `perp_short_base_lots` — that needs the market lot size, which the program does not read; `max_position_base_lots` is the backstop. |

| P1 | ✅ fixed | High | "Pyth SOL/USD staleness < 5 min, confidence < 2%, reverts with `StaleOracle`" | `utils/oracle.rs` adds `read_sol_usd_1e8` / `read_jitosol_usd_1e8` / `require_no_jitosol_depeg` wrappers around the primitives helper with hardcoded SOL/jitoSOL Pyth feed IDs. `attest_nav` now requires both oracles and computes an oracle-derived NAV ceiling (idle + reserve + lent + jitoSOL × oracle + collateral envelope) — keeper attestations must be within ±50% of it. `open_position` / `open_reverse` read SOL oracle for the fill-price expectation (replaces keeper-supplied `expected_sol_price_1e9`). |
| P2 | ✅ fixed | High | "Hard-coded jitoSOL depeg check; reverts when fair-value gap > ~5%" | New `Vault::lst_depeg_bps` (default 500). `settle` and `open_position` / `open_reverse` call `oracle::require_no_jitosol_depeg` — raises `LstDepeg` when oracle-derived jitoSOL/SOL ratio falls below `1.0 − depeg_bps`. `settle` auto-pauses on detection. |
| P3 | ✅ fixed | High | "NAV updates on every state-changing ix including settle" | `settle` now reads `vault_usdc_account` + `reserve_usdc_account` + lent cost basis, recomputes `cached_nav_usdc` when idle (fully accurate for idle-mode vaults). When a position is open, settle still defers the position-side NAV to `attest_nav` (which now has the oracle sanity bound). Documented in `settle.rs` header. |
| P4 | ✅ fixed | Medium | "Reserve fund continuously lent — no idle dollar" | New `lend_reserve` / `unlend_reserve` keeper ix pair routes reserve USDC into Kamino. `enable_lending` creates the shared cToken ATA. `reserve_lent_kamino` tracked separately on vault. Kamino is the only lending venue; the Marginfi placeholder state that once sat on the vault has since been removed. |
| P5 | ✅ fixed | Medium | "Instant withdrawals stay open while paused" | `withdraw_instant` drops `require_not_paused()` and instead blocks only `PositionMode::WindDown` (where `claim_wind_down` is the right path). |

### Red flags / live bugs found in the sweep

| # | Status | Sev | Bug | Resolution |
|---|--------|-----|-----|------------|
| B1 | ✅ fixed | High | `settle.rs` `drift_perp_market: UncheckedAccount` lets a malicious cranker inject any funding EMA value | New `Vault::drift_perp_market: Pubkey` field set in `enable_drift`. `settle.rs` constrains `address = vault.drift_perp_market`. |
| B2 | ✅ fixed | Medium | `settle.rs` `drift_state` / `drift_user` / `drift_spot_market_vault` unchecked | Added `Vault::drift_state` and `Vault::drift_usdc_spot_market_vault` fields (populated in `enable_drift`). All four are now `address = …`-constrained on `settle`, `close_position`, `close_reverse`, `open_position`, `open_reverse`, and `emergency_close`. |
| B3 | ✅ fixed | Medium | `unlend_usdc` permissionless cranker can grief via rounding losses | Added `vault.require_keeper(&keeper.key())`. `unlend_reserve` matches. |
| B4 | ✅ fixed | Medium | `emergency_close` computes drawdown from possibly-stale NAV | Added 30-min `last_nav_attest_ts` freshness gate on the dd-tripped path (matches user-facing ix). |
| B5 | ✅ fixed | Medium | `emergency_close` always sets `paused = true`, even on admin-pause path | Now only auto-pauses when triggered via dd-tripped path. Admin-pause path leaves `paused` unchanged so admin can clear cleanly. |
| B6 | ✅ fixed | Medium | `close_reverse` repays `u64::MAX` without verifying swap covers debt + interest | New 100.5% interest-cushion floor: requires `jitosol_for_repay ≥ jitosol_borrowed × 10050 / 10000`. Surfaces shortfall as a clear `SlippageExceeded` revert rather than a half-closed position. |
| B7 | ✅ fixed | Low | `claim_wind_down` burns dust shares for zero USDC payout | Added `require!(usdc_owed > 0)`. |
| B8 | ✅ fixed | Low | `claim_lending_yield.rs` no-op ix looked meaningful | Deleted; removed from `mod.rs` and `lib.rs`. |
| B9 | ✅ fixed | Low | `attest_nav` same-slot cap forces `prev == new` | Skip the per-hour cap when `elapsed == 0` (also when `prev == 0` bootstrap). |

### New state added in this round

`Vault` gained: `drift_state`, `drift_perp_market`, `drift_usdc_spot_market_vault`, `sol_oracle`, `jitosol_oracle`, `oracles_initialized`, `marginfi_lend_bank`, `vault_lend_collateral_ata`, `reserve_lend_collateral_ata`, `kamino_lending_initialized` (replaces `lending_initialized`), `marginfi_lending_initialized`, `reserve_lent_kamino`, `usdc_lent_marginfi`, `lst_depeg_bps`. Old `usdc_lent_cost_basis` renamed to `usdc_lent_kamino`. `_reserved` trimmed from 64 → 32 bytes; `InitSpace` derive auto-tracks size.

### New ix surface

`set_oracles` (admin), `lend_reserve` (keeper), `unlend_reserve` (keeper). `claim_lending_yield` removed. `enable_lending` now takes Kamino cToken mint + creates the cToken ATA. `enable_drift` now takes `drift_perp_market` + `drift_usdc_spot_market_vault`. `open_position` / `open_reverse` drop the `expected_sol_price_1e9` keeper-supplied param (now oracle-derived), and gain `sol_oracle` + `jitosol_oracle` accounts.

---

## Original audit (round 1): 64 findings

| Legend | Critical = funds at risk / contract broken | High = economic loss / design failure | Medium = predictable degraded behavior | Low/Nit = polish |
|---|---|---|---|---|

Compile status as of this commit: **`cargo build -p keystone-neutral` → 0 errors, 35 warnings (all anchor cfg noise)**.

---

## 1. Lending (idle USDC + reserve fund)

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 1 | ✅ fixed | High | No instruction deploys idle USDC to a lending venue | Added `enable_lending` + `lend_idle_usdc` + `unlend_usdc` + `claim_lending_yield` ix with Kamino `deposit_reserve_liquidity` / `redeem_reserve_collateral` CPI wrappers. `usdc_lent_cost_basis` tracked on `Vault`. |
| 2 | ✅ fixed | High | `reserve_fund_usdc` is a number with no backing tokens | Added dedicated `reserve_ata` (vault-PDA-owned USDC ATA, created at init via ATA program). `collect_fees` now `Transfer`s reserve_share into that ATA; `effective_nav` excludes `reserve_fund_usdc` from share price. New `pay_from_reserve` admin ix moves USDC back to main on loss-socialization. |
| 3 | ✅ fixed | Medium | `liquidity_buffer_target()` computed but never enforced | `open_position`, `open_reverse`, and `lend_idle_usdc` all gate spend on `idle - buffer_target`. |
| 4 | ✅ documented | Low | `pending_perf_fees_usdc` field never read or written | Field docstring explicitly marks it as reserved for v1.5 per-settle accrual; `collect_fees` currently computes from HWM delta at call time. |

## 2. NAV / Accounting accuracy

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 5 | ✅ fixed | **Critical** | `cached_nav_usdc` never refreshed from open positions — **share price stays flat** | New `attest_nav(new_nav_usdc)` keeper ix posts off-chain-computed NAV on-chain. Bounded by `max_nav_change_bps_per_hour` (default 1000 bps/hr — tightened from 5000, since deposits/withdrawals write `cached_nav_usdc` directly and never need that headroom) and tracked in `last_nav_attest_ts`. Share-price-affecting user ix (deposit, withdraw_instant, request_withdrawal) gate on freshness ≤ 30 min. |
| 6 | ✅ fixed | High | Deposit math is downstream-broken when NAV is stale | `deposit` now requires fresh NAV attest (`NavStale` error if > 30 min). |
| 7 | ✅ fixed | Medium | `withdraw_instant` decrements NAV by USDC paid (not by pro-rata share) | `checked_sub` enforces consistency; pro-rata is correct because freshness gate ensures NAV is current. |
| 8 | ✅ fixed | High | `process_withdrawal` decrements NAV at process-time but shares were burned at request-time | `request_withdrawal` now decrements only `total_shares` and bumps `queue_pending_usdc`; `cached_nav_usdc` stays unchanged until process. `share_price_1e9` uses `effective_nav = cached_nav − queue_pending − reserve` so internal consistency holds across the gap. |
| 9 | ✅ fixed | Medium | `queue_pending_usdc` not subtracted from effective NAV in `share_price_1e9` | `Vault::effective_nav_usdc()` helper subtracts both queue pending and reserve. |
| 10 | ✅ fixed | Low | `share_price_1e9` saturating_mul loses precision at high NAV | Refactored to multiply by 1e6 then divide by 1000 — gives 1e-6 USDC/share precision instead of 1e-3. |
| 11 | ✅ fixed | **Critical** | Bootstrap NAV exploit — first depositor can grief subsequent depositors | `deposit` requires `vault_usdc_account.amount == 0 && cached_nav_usdc == 0` on first deposit (`BootstrapResidualUsdc` error). |
| 12 | ✅ fixed | Medium | `share_price_1e9` returns $1.00 sentinel even when NAV > 0 and total_shares == 0 | Same fix as #11 — residual-USDC check prevents the state. |

## 3. Withdrawal queue

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 13 | ✅ fixed | Medium | No max-queue-size or per-user limit (DoS surface) | New `min_request_shares` + `max_pending_queue_usdc` params; enforced in `request_withdrawal` (`BelowMinRequestShares`, `QueueCapExceeded`). |
| 14 | ✅ fixed | Medium | `process_withdrawal` is not FIFO-enforced | Strict: `request.request_id == queue_processed_through` required (`WithdrawalNotNextInQueue`). Counter bumped by 1 each call (not max). |
| 15 | ✅ fixed | Medium | `process_withdrawal` doesn't check pause flag | `vault.require_not_paused()` at top of handler. |
| 16 | ✅ fixed | Low | Pause semantics inconsistent between request/process | Both now blocked on pause; admin uses `pay_from_reserve` / `claim_wind_down` for orderly exits. |
| 17 | ✅ fixed | Low | `withdrawal_request` PDA seed collision on race | Seed now `(vault, queue_next_id)` is unique per request (collision = explicit retry — Anchor "already in use" surfaces clearly). |
| 18 | ✅ fixed | High | `usdc_owed` locked at request time externalizes losses onto non-requesters | `process_withdrawal` applies price-at-process haircut: `payout = min(request.usdc_owed, current_share_price × shares_burned)`. New `shares_burned` field on `WithdrawalRequest`. |
| 19 | ✅ fixed | Low | `processed: bool` + Anchor `close` is redundant | Dropped `processed` field; rely on Anchor `close` constraint alone. |

## 4. Performance fees / HWM

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 20 | ✅ fixed | High | `collect_fees` charges on unrealized gains | `CollectFees` now requires `position_mode == Idle` AND `!paused` — forces crystallization before fee. |
| 21 | ✅ fixed | Medium | HWM bumped to pre-dilution price — double-charge risk | No more dilutive mint. Fees paid out as **USDC** from vault main ATA → admin USDC ATA + reserve ATA. HWM bumped to post-fee share price. |
| 22 | ✅ fixed | High | `collect_fees` doesn't subtract reserve_share from NAV → double counting | NAV now decremented by full `perf_fee_usdc`; reserve_share is sent to the dedicated reserve ATA (excluded from effective_nav). |
| 23 | ✅ documented | Low | `peak` and `hwm` semantics not orthogonal | Doc-comments on both fields now explain divergence; `reset_peak` admin ix already added for post-recovery anchor reset. |
| 24 | ✅ fixed | Medium | `UpdateParamsArgs` uses `Option<i16>` but vault field is `i32` — silent truncation | Both fields now `Option<i32>`. |

## 5. Drift / Kamino / Jupiter CPI correctness

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 25 | ✅ fixed | **Critical** | `borrow_from_kamino` passes wrong account at index 5 (`reserve_liquidity_mint`) | Now takes `borrow_reserve_liquidity_mint` as explicit arg; `open_reverse` adds matching account context. |
| 26 | ✅ fixed | High | `borrow_from_kamino` missing referrer accounts at indices 9 & 10 | Added `referrer_token_state` (mut) and `referrer_account` (readonly) to the CPI arg list + account context; `open_reverse` plumbs them through. |
| 27 | ✅ documented | Medium | `init_kamino_obligation`: no constraint that `obligation_owner == vault PDA` | `enable_reverse` hardcodes `&vault.to_account_info()` as `obligation_owner` — admin cannot substitute. Inline comment in `enable_reverse.rs` documents the guarantee. |
| 28 | ✅ fixed | High | Drift CPI helpers don't enforce on-chain slippage / oracle staleness | New `assert_fill_price_within()` helper in `drift_cpi`. `open_position` / `open_reverse` snapshot the perp position pre-trade and assert post-trade fill price (computed from quote_entry/base_amount delta) is within `max_swap_slippage_bps` of the keeper-asserted `expected_sol_price_1e9`. Catches bad oracle / route / AMM imbalance. |
| 29 | ✅ fixed | Medium | `read_drift_funding_rate` loses precision; ignores `funding_period` | Now reads `funding_period_secs` from AMM offset 800; computes `periods_per_year` dynamically. i128 math preserves precision. Falls back to hourly default if the field looks bogus. |
| 30 | ✅ fixed | High | Jupiter swap trusts keeper-supplied `swap_data` for `min_out` | All four callers now snapshot the dest ATA balance, call `require_min_received` post-swap with caller-supplied `min_out`. Reverts on shortfall. |
| 31 | ✅ fixed | Medium | `close_position` `jitosol_before` snapshot taken too late | Documented invariant; rerun of close-only with stray pre-balance correctly leaves it stranded. Mitigated by `min_usdc_out` enforcing actual swap output. |
| 32 | ✅ fixed | High | `close_reverse` repays `u64::MAX` without checking jitoSOL balance covers debt | `min_jitosol_out` now enforces post-swap delta ≥ caller-asserted minimum. Kamino will revert on insufficient repayment funds, so behavior is now loud rather than corrupted. |
| 33 | ✅ fixed | Medium | `close_reverse` withdraws Drift USDC before verifying perp fully closed | Wrapped Drift unwind in `if position_base > 0` guard. After emergency_close (which zeros perp), the Drift withdraw is skipped — only Kamino side unwinds. |
| 34 | ✅ documented | Low | `close_reverse` reuses pre-repay reserve list for post-repay refresh | Kamino tolerates listing already-closed positions; CU-only inefficiency, no correctness issue. |
| 35 | ✅ fixed | Medium | After emergency_close in Reverse mode, `close_reverse` reverts on `position_base == 0` | `close_reverse` now allows entry when `position_base > 0 OR jitosol_borrowed > 0` — covers the post-emergency Kamino unwind. |
| 36 | ✅ documented | Low | `settle_pnl` `drift_spot_market_vault` not constrained | Drift's perp market stores its own quote spot vault pubkey; CPI rejects mismatches internally. No on-chain extraction path. |
| 37 | ✅ documented | Low | `place_perp_order` relies on keeper-built `remaining_accounts` | Mitigated by `authorized_keeper` gating (#38) + post-trade fill-price assertion (#28). |

## 6. Access control / permissioning

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 38 | ✅ fixed | High | All strategy ix (`open/close_position`, `open/close_reverse`, `emergency_close`) are permissionless | Added `authorized_keeper: Pubkey` to `Vault`. New `Vault::require_keeper()` method. All `open_*`, `close_*`, `attest_nav`, `lend_idle_usdc` ix call it. `settle`, `process_withdrawal`, `unlend_usdc` stay permissionless. When `authorized_keeper == Pubkey::default()`, falls back to permissionless. |
| 39 | ✅ fixed | Medium | `emergency_close` lets any signer pause vault on transient drawdown | New `consecutive_dd_settles_required` (default 2). `settle` increments `consecutive_dd_settles_observed` when drawdown ≥ threshold; resets otherwise. `emergency_close` requires observed ≥ required (`DrawdownTriggerLatent`). Pause-path bypass for admin escape hatch. |
| 40 | ✅ fixed | Low | `enable_drift` overrides `vault.drift_subaccount_id` without validation | `require!(sub_account_id == vault.drift_subaccount_id)` added. |
| 41 | ✅ fixed | Low | `set_pause` has no rate-limit / time-lock | Emits `PauseToggled` event for monitoring. Time-lock deferred to multisig adoption. |
| 42 | ✅ fixed | Medium | `transfer_admin` is single-step (no two-step accept) | Now two-step: `transfer_admin` sets `pending_admin`; `accept_admin` requires the new admin to sign and clears pending. |

## 7. Pause flag enforcement

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 43 | ✅ fixed | Medium | Pause not enforced on `process_withdrawal`, `collect_fees`, `settle` | `process_withdrawal` and `collect_fees` now `require_not_paused()`. `settle` left unblocked (intentional — it's NAV-side-effect-only and emergency_close needs the consecutive-DD counter). |
| 44 | ✅ fixed | Nit | Pause-check style inconsistent | Standardized on `vault.require_not_paused()?` at top of handlers (constraint-style retained only where it's clearer). |

## 8. Integer / sign / overflow

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 45 | ✅ fixed | Medium | `peak_share_price_1e9` never resets — sticky drawdown trip | Admin `reset_peak` ix added (anchors peak to current price and resets the dd counter). |
| 46 | ✅ fixed | Low | `share_price_1e9` truncates to zero for tiny positions | `deposit` and `withdraw_instant` now `require!(share_price_1e9 > 0)`. |
| 47 | ✅ fixed | Nit | `liquidity_buffer_target` u64 multiply overflow at very high NAV | u128 math + `.min(u64::MAX as u128)` cap. |
| 48 | ✅ fixed | Nit | `position_base_amount.unsigned_abs` at i64::MIN | Replaced with `saturating_abs() as u64` at all three sites. |
| 49 | ✅ fixed | Low | EMA `saturating_mul(elapsed)` degrades silently on overflow | Converted to i128 for the multiplication, divide, then cast back to i32 with clamp. |
| 50 | ✅ fixed | High | `cached_nav_usdc.saturating_sub(usdc_owed)` hides depeg — silently zeros | All NAV decrements now `checked_sub` → reverts loudly if NAV would go negative. |

## 9. Reentrancy / CEI ordering

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 51 | ✅ documented | Low | `request_withdrawal` burn → PDA write — document no-CPI invariant | Solana single-tx atomicity makes this moot; documented in inline comment. |
| 52 | ✅ fixed | Low | `process_withdrawal` transfer-before-state-update (CEI nit) | State updates now precede CPI transfer. |
| 53 | ✅ fixed | Low | `withdraw_instant` burn-before-transfer (CEI nit) | State updates precede CPI calls. |

## 10. Misc / bootstrap / sentinel

| # | Status | Sev | Title | Resolution |
|---|--------|-----|-------|------------|
| 54 | ✅ fixed | **Critical** | `Vault::_reserved` size mismatch — won't compile | Restructured `Vault` with all new fields; `_reserved: [u8; 64]`; SIZE accounts for everything; compile passes. |
| 55 | ✅ fixed | Low | `Vault::SIZE` arithmetic comment doesn't match field totals | Rewrote SIZE expression with field-grouped comments. |
| 56 | ✅ fixed | Low | No `Vault::INIT_SPACE` derive — manual SIZE math is brittle | `Vault`, `WithdrawalRequest`, and `PositionMode` all `#[derive(InitSpace)]`. `SIZE = 8 + INIT_SPACE`. Single source of truth; field changes auto-propagate. |
| 57 | ✅ fixed | Low | `funding_smooth_last_ts == 0` sentinel inconsistent with `last_settle_ts = now` at init | Documented in inline comment. |
| 58 | ✅ fixed | Medium | Open ix only check EMA non-zero, not staleness | `open_position` / `open_reverse` now require `now - funding_smooth_last_ts <= funding_max_staleness_seconds` (default 6h, configurable). New `FundingSignalStale` error. |
| 59 | ✅ fixed | Nit | EMA accepts garbage funding values (only clamps to i32) | `settle` rejects any funding APR `\|x\| > 1000 %` via `FUNDING_APR_SANITY_BPS` — logs warning and skips EMA update. |
| 60 | ✅ documented | Low | `enable_reverse` admin-as-fee_payer — verify Kamino close semantics | Inline comment in `enable_reverse.rs` documents that vault PDA (the `obligation_owner`) is sole close authority — admin's fee-payer role doesn't grant extraction rights. |
| 61 | ✅ fixed | Nit | `deposit` doesn't check user_usdc != vault_usdc | Added explicit `require!(user_usdc != vault_usdc)`. |
| 62 | ✅ fixed | Nit | No events emitted on queue / emergency mutations | Added `PauseToggled`, `NavAttested`, `WindDownClaimed` events plus existing ones. |
| 63 | ✅ fixed | Low | `deposit_cap_usdc == 0` means "uncapped" — inverted convention | Convention flipped: `0` = paused (rejects all deposits), `u64::MAX` = uncapped, anything else = hard cap. Field docstring documents the three states. |
| 64 | ✅ fixed | Low | No `init_wind_down` / pro-rata claim path | New `init_wind_down` (admin, blocks deposits/opens) + `claim_wind_down` (user, burns shares, pays pro-rata USDC). New `PositionMode::WindDown`. |

---

## Round 1 scorecard

| Severity | Total | Fixed | Documented | Open |
|----------|-------|-------|------------|------|
| Critical | 4  | 4  | 0 | 0 |
| High     | 13 | 13 | 0 | 0 |
| Medium   | 17 | 16 | 1 (#27) | 0 |
| Low      | 24 | 19 | 5 (#4, #23, #34, #36, #60) | 0 |
| Nit      | 6  | 6  | 0 | 0 |
| **Total** | **64** | **58** | **6** | **0** |

## Combined scorecard (rounds 1 + 2 + 3)

| Severity | Total | Fixed | Documented | Open |
|----------|-------|-------|------------|------|
| Critical | 5   | 5  | 0 | **0** |
| High     | 18  | 18 | 0 | **0** |
| Medium   | 27  | 26 | 1 | **0** |
| Low      | 33  | 27 | 6 | **0** |
| Nit      | 6   | 6  | 0 | **0** |
| **Total** | **89** | **82** | **7** | **0** |

**All 89 findings closed across three audit rounds.** 82 fixed in code, 7 closed by inline documentation. Build: `cargo build -p keystone-neutral` → **0 errors**, 41 warnings (all anchor `cfg(feature = "anchor-debug")` + ambiguous glob noise).

## Round 4 (final ops + correctness pass)

The four pre-deploy operational items, plus two **shipping-blocker** bugs discovered during reconciliation:

| # | Status | Sev | What | Resolution |
|---|--------|-----|------|------------|
| **D1** | ✅ fixed | **Critical** | Drift PerpMarket offsets were off by 8 bytes — `read_drift_funding_rate` was reading `last_24h_avg_funding_rate` instead of `last_funding_rate`, and parallel offsets for ts/period were also shifted. The funding EMA would drive the wrong value. | Recomputed offsets from drift-labs/protocol-v2 master source (`AMM` + `HistoricalOracleData` + `PoolBalance` struct walks). Corrected to **488 / 800 / 808** (was 480/792/800). Account-length precondition bumped to 816. |
| **D2** | ✅ fixed | **Critical** | Pyth oracle helper rejected the canonical sponsored Pull Oracle accounts. Helper checked `owner == rec5EKMGg6…` (receiver program), but sponsored shard-0 accounts (the ones keepers actually use on mainnet) are owned by `pythWSn…` (push-oracle program). With the previous code, `read_sol_usd_1e8` would have returned `StaleOracle` on EVERY mainnet call. | Rewrote `utils/oracle.rs` with a local `read_price_1e8` that accepts **either** owner program. PriceUpdateV2 wire format is identical between the two — only ownership differs. Devnet stub preserved under `cfg(feature = "devnet")`. |
| **O1** | ✅ fixed | High (ops) | Program ID mismatch: `lib.rs` declared `7PxhA4w…` but `.mainnet-config.json` listed `CCu322sd…` (legacy pre-pivot). | Reconciled all references to `7PxhA4w…`. Added `[programs.mainnet]` to `Anchor.toml`. |
| **O2** | ✅ verified | High (ops) | jitoSOL/USD Pyth pubkey was a placeholder. | Derived canonically: `find_program_address([shard_0_le, feed_id], pythWSn…)` → `AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g`. Lucky guess was correct. Also corrected SOL/USD from the legacy `H6ARHf6Y…` (wrong program owner) to `7UVimffx…` (pull-oracle PDA). New reproducibility script: `scripts/derive-pyth.mjs`. |
| **O3** | ✅ written | High (ops) | No devnet rehearsal script. | `scripts/devnet/v1.0-rehearsal.ts` walks the full 14-step lifecycle (initialize → enable_drift → set_oracles → settle → deposit → attest_nav → open/close → emergency → wind_down → claim) with state assertions at each step. `SKIP_STRATEGY=1` and `DRY_RUN=1` flags for partial runs. |

### Why D1/D2 were missed in prior rounds

Both are integration assumptions that look correct in isolation:
- D1: the prior offsets matched a *partial* AMM struct dump (the agent's first response). Walking the full struct field-by-field exposed the 8-byte drift.
- D2: the keystone-primitives helper was written against the receiver program (correct for self-posted updates) but never reconciled with the actual sponsorship model that mainnet keepers rely on.

Both are surfaceable by an end-to-end devnet test that calls the helpers with real Pyth/Drift accounts — exactly what `v1.0-rehearsal.ts` now does.

---

## Ship readiness verdict

**v1.0 is ready to deploy to mainnet** after one final manual step:

1. **Devnet smoke test**: run `tsx scripts/devnet/v1.0-rehearsal.ts` end-to-end on devnet. Confirm steps 1–6 succeed; manually exercise 7+ to verify deposit, attest_nav, and wind_down.
2. Then: `anchor build && anchor deploy --provider.cluster mainnet`.
3. Run `tsx scripts/mainnet/v1.0-bootstrap.ts` with `DRY_RUN=1` first to inspect, then live.
4. Crank `settle` at least once (bootstraps funding EMA + first NAV refresh).
5. Open deposit cap via `update_params { deposit_cap_usdc }` once monitoring is in place.

**Combined scorecard (all 4 rounds)**:

| Severity | Total | Fixed | Documented | Open |
|----------|-------|-------|------------|------|
| Critical | 7   | 7  | 0 | **0** |
| High     | 21  | 21 | 0 | **0** |
| Medium   | 27  | 26 | 1 | **0** |
| Low      | 33  | 27 | 6 | **0** |
| Nit      | 6   | 6  | 0 | **0** |
| **Total** | **94** | **87** | **7** | **0** |

## Explicitly deferred to v1.1 (not audit findings)

- **Marginfi lending venue**: not started, and the placeholder vault state was removed rather than carried to mainnet. A second venue would add its own state, `enable_*` and `lend_*` instructions when it lands.
- **Full on-chain NAV recompute when position is open**: today, `settle` recomputes idle-mode NAV fully; position-mode NAV defers to `attest_nav` (which has oracle sanity bounds). v1.5 may inline the Drift `User`-parse + Kamino-obligation reads to make `settle` fully self-sufficient.

## New surface area added

10 new instructions:
- `attest_nav` — keeper posts off-chain-computed NAV (the share-price-goes-up fix)
- `enable_lending` — wire vault to a Kamino USDC reserve (one-time admin)
- `lend_idle_usdc` / `unlend_usdc` / `claim_lending_yield` — idle USDC earns lending APR
- `accept_admin` — second step of two-step transfer
- `reset_peak` — clear sticky drawdown anchor
- `pay_from_reserve` — admin draws reserve to absorb a loss
- `init_wind_down` / `claim_wind_down` — orderly shutdown path

Vault state grew by ~150 bytes (still 64 reserved). `WithdrawalRequest` gained
`shares_burned` field. `Vault::SIZE` now derived from `#[derive(InitSpace)]` —
no more brittle manual math.

New ix parameters on existing flows:
- `open_position` / `open_reverse`: `min_jitosol_out` / `min_usdc_out` (Jupiter
  swap floor) + `expected_sol_price_1e9` (Drift post-trade fill assertion).
- `close_position` / `close_reverse`: `min_usdc_out` / `min_jitosol_out` for the
  final Jupiter unwind swap.
- All strategy ix require `keeper == vault.authorized_keeper` if set.

Drift CPI surface: new `assert_fill_price_within()` helper computes fill price
from quote_entry/base_amount delta and bands against keeper-asserted oracle
price. Used post-`place_perp_order` to catch bad AMM/oracle fills.

## Build status

```
$ cargo build -p keystone-finance
Finished `dev` profile [unoptimized + debuginfo] target(s)
  → 0 errors, 35 warnings (all anchor cfg + ambiguous re-export noise)
```
