//! Unit tests for the pure NAV / performance-fee accounting on `Vault`.
//! These exercise `effective_nav_usdc`, `gross_effective_nav_usdc`,
//! `share_price_1e9`, and `accrue_perf_fees` — the crystallization logic behind
//! audit findings F1/F2/F3 — with no Solana runtime, so they run under a plain
//! `cargo test`.

use super::*;

/// Minimal vault for exercising the pure NAV / fee accounting helpers.
/// Starts empty, at $1.00 HWM, with a 20% perf fee.
fn tv() -> Vault {
    Vault {
        admin: Pubkey::default(),
        pending_admin: Pubkey::default(),
        bump: 0,
        _padding_0: [0; 7],
        usdc_mint: Pubkey::default(),
        jitosol_mint: Pubkey::default(),
        ksusd_mint: Pubkey::default(),
        phoenix_trader: Pubkey::default(),
        phoenix_market: Pubkey::default(),
        phoenix_global_config: Pubkey::default(),
        canonical_mint: Pubkey::default(),
        phoenix_canonical_ata: Pubkey::default(),
        phoenix_perp_asset_id: 0,
        phoenix_initialized: false,
        _padding_1: [0; 7],
        kamino_lend_reserve: Pubkey::default(),
        vault_lend_collateral_ata: Pubkey::default(),
        kamino_lending_initialized: false,
        _padding_lend: [0; 7],
        usdc_lent_kamino: 0,
        sol_oracle: Pubkey::default(),
        jitosol_oracle: Pubkey::default(),
        jito_stake_pool: Pubkey::default(),
        oracles_initialized: false,
        _padding_oracles: [0; 7],
        total_shares: 0,
        cached_nav_usdc: 0,
        last_settle_ts: 0,
        last_nav_attest_ts: 0,
        hwm_share_price_1e9: 1_000_000_000,
        peak_share_price_1e9: 1_000_000_000,
        pending_perf_fees_usdc: 0,
        position_mode: PositionMode::Idle,
        _padding_3: [0; 7],
        position_base_amount: 0,
        usdc_margin_posted: 0,
        last_mode_change_ts: 0,
        queue_next_id: 0,
        queue_processed_through: 0,
        queue_pending_usdc: 0,
        liquidity_buffer_bps: 1_000,
        instant_buffer_bps: 200,
        funding_threshold_normal_bps: 0,
        perf_fee_bps: 2_000,
        min_dwell_seconds: 0,
        max_swap_slippage_bps: 50,
        emergency_close_dd_bps: 500,
        deposit_cap_usdc: u64::MAX,
        min_request_shares: 0,
        max_pending_queue_usdc: u64::MAX,
        max_nav_change_bps_per_hour: 5_000,
        funding_max_staleness_seconds: 21_600,
        consecutive_dd_settles_required: 2,
        consecutive_dd_settles_observed: 0,
        lst_depeg_bps: 500,
        _padding_params: [0; 4],
        paused: false,
        _padding_4: [0; 7],
        authorized_keeper: Pubkey::default(),
        funding_apr_smoothed_bps: 0,
        _padding_5: [0; 4],
        funding_smooth_last_ts: 0,
        max_position_base_lots: 0,
        min_margin_bps: 900,
        // No hurdle by default: the existing fee tests assert the raw
        // high-water-mark behaviour. The hurdle tests set it explicitly.
        hurdle_apr_bps: 0,
        last_fee_accrual_ts: 0,
        perp_base_lot_lamports: 10_000_000,
        delta_band_bps: 25,
        max_rebalance_clip_lots: 0,
        last_rebalance_ts: 0,
        hard_margin_floor_bps: 0,
        mint_window_seconds: 0,
        mint_limit_per_window_usdc: 0,
        mint_window_start_ts: 0,
        minted_in_window_usdc: 0,
        client_order_seq: 0,
        phoenix_perp_asset_map: Pubkey::default(),
    }
}

/// Mint shares against USDC at the current NET share price (mirrors deposit,
/// which accrues fees BEFORE minting).
fn deposit(v: &mut Vault, usdc: u64) {
    v.accrue_perf_fees(0);
    let price = v.share_price_1e9();
    let shares = (usdc as u128 * 1_000_000_000u128 / price as u128) as u64;
    v.total_shares += shares;
    v.cached_nav_usdc += usdc;
}

#[test]
fn effective_nav_subtracts_pending_fees() {
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000; // $1
    v.queue_pending_usdc = 100_000;
    v.pending_perf_fees_usdc = 30_000;
    assert_eq!(v.gross_effective_nav_usdc(), 900_000);
    assert_eq!(v.effective_nav_usdc(), 870_000);
}

#[test]
fn no_accrual_at_or_below_hwm() {
    let mut v = tv();
    deposit(&mut v, 1_000_000); // 1M shares at $1.00
    v.accrue_perf_fees(0);
    assert_eq!(v.pending_perf_fees_usdc, 0);
    assert_eq!(v.hwm_share_price_1e9, 1_000_000_000);
}

#[test]
fn accrues_twenty_percent_of_gain_above_hwm() {
    let mut v = tv();
    deposit(&mut v, 1_000_000); // 1M shares, price $1.00
    // NAV rises 10% → gross price 1.1. Gain = 100_000 USDC; 20% fee = 20_000.
    v.cached_nav_usdc = 1_100_000;
    v.accrue_perf_fees(0);
    assert_eq!(v.pending_perf_fees_usdc, 20_000);
    assert_eq!(v.hwm_share_price_1e9, 1_100_000_000);
    // Net effective NAV = 1_100_000 − 20_000 = 1_080_000.
    assert_eq!(v.effective_nav_usdc(), 1_080_000);
}

#[test]
fn depositor_above_hwm_is_not_charged_on_prior_gain() {
    // The phantom-gain bug (F3): a deposit that lands above the HWM must not be
    // retroactively charged a fee on appreciation that predates it.
    let mut v = tv();
    deposit(&mut v, 1_000_000); // depositor A: 1M shares at $1.00
    // NAV appreciates 20% before B arrives → gross price 1.2.
    v.cached_nav_usdc = 1_200_000;
    // Depositor B enters (accrues first, then mints at the net price).
    deposit(&mut v, 1_200_000);
    // A's gain: 200_000 × 20% = 40_000 reserved. B contributed nothing to it.
    assert_eq!(v.pending_perf_fees_usdc, 40_000);

    // No further appreciation. Total fee owed stays 40_000 — B is never charged
    // for A's pre-entry gain, no matter how many times we accrue.
    v.accrue_perf_fees(0);
    assert_eq!(v.pending_perf_fees_usdc, 40_000);

    // Sanity: B's shares were minted at the net price (1.16), not gross (1.2).
    // net NAV before B = 1_200_000 − 40_000 = 1_160_000 over 1M shares = 1.16.
    // B's 1_200_000 USDC buys 1_200_000 / 1.16 ≈ 1_034_482 shares.
    let b_shares = v.total_shares - 1_000_000;
    assert!(b_shares > 1_030_000 && b_shares < 1_040_000, "b_shares={}", b_shares);
}

#[test]
fn fee_never_exceeds_gross_nav() {
    let mut v = tv();
    deposit(&mut v, 1_000_000);
    v.perf_fee_bps = 10_000; // pathological 100% fee
    v.cached_nav_usdc = 5_000_000; // huge jump
    v.accrue_perf_fees(0);
    assert!(v.pending_perf_fees_usdc <= v.gross_effective_nav_usdc());
}

// ── Hurdle rate ────────────────────────────────────────────────────────────
//
// Without a hurdle the 20% performance fee applies to EVERY dollar of gain,
// including the parked leg — which is just Kamino USDC lending that the holder
// could do herself. Measured at a 3.50% lend rate that leaves the holder with
// 2.80% net, i.e. 70bps WORSE than not using the vault at all. The hurdle
// ratchets the high-water mark forward at `hurdle_apr_bps`/yr so the fee only
// bites on the excess over that benchmark.

const YEAR: i64 = 31_536_000;
/// A plausible on-chain epoch. Must be non-zero: `accrue_perf_fees` treats
/// `last_fee_accrual_ts == 0` as "never initialised" and skips the ratchet, so
/// that a vault whose field is still zero-filled cannot back-date the hurdle to
/// 1970 and zero out fees forever.
const T0: i64 = 1_700_000_000;

#[test]
fn hurdle_absorbs_a_benchmark_return_entirely() {
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000); // $1,000
    v.last_fee_accrual_ts = T0;

    // One year at exactly the 3.50% benchmark: no outperformance, no fee.
    v.cached_nav_usdc = 1_035_000_000;
    v.accrue_perf_fees(T0 + YEAR);
    assert_eq!(v.pending_perf_fees_usdc, 0);
}

#[test]
fn hurdle_charges_only_the_excess() {
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;

    // 6.50% gross against a 3.50% hurdle = 300bps of outperformance.
    // 20% of $30 = $6.00, vs $13.00 with no hurdle.
    v.cached_nav_usdc = 1_065_000_000;
    v.accrue_perf_fees(T0 + YEAR);
    let fee = v.pending_perf_fees_usdc;
    assert!(
        (5_900_000..=6_100_000).contains(&fee),
        "expected ~$6.00 of fee on 300bps of excess, got {}",
        fee
    );
}

#[test]
fn hurdle_of_zero_is_the_old_behaviour() {
    let mut a = tv();
    let mut b = tv();
    b.hurdle_apr_bps = 0;
    deposit(&mut a, 1_000_000_000);
    deposit(&mut b, 1_000_000_000);
    b.last_fee_accrual_ts = T0;
    a.cached_nav_usdc = 1_065_000_000;
    b.cached_nav_usdc = 1_065_000_000;
    a.accrue_perf_fees(T0);
    b.accrue_perf_fees(T0 + YEAR);
    assert_eq!(a.pending_perf_fees_usdc, b.pending_perf_fees_usdc);
}

#[test]
fn an_uninitialised_timestamp_does_not_ratchet() {
    // The zero-filled-field hazard the `> 0` guard exists for: without it, dt
    // would be the whole Unix epoch (~55 years) and the hurdle would swallow
    // every fee the vault ever earns.
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = 0;
    v.cached_nav_usdc = 1_065_000_000;
    v.accrue_perf_fees(T0);
    assert_eq!(v.pending_perf_fees_usdc, 13_000_000); // full 20% of the $65 gain
    assert_eq!(v.last_fee_accrual_ts, T0); // ...but the clock is now set
}

#[test]
fn hurdle_does_not_ratchet_on_an_empty_vault() {
    // A vault sitting at zero shares for a year must not accumulate a hurdle
    // debt that the first depositor then has to climb out of.
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    v.last_fee_accrual_ts = T0;
    v.accrue_perf_fees(T0 + YEAR);
    assert_eq!(v.hwm_share_price_1e9, 1_000_000_000);
    assert_eq!(v.last_fee_accrual_ts, T0 + YEAR);
}

#[test]
fn hurdle_ratchet_is_proportional_to_elapsed_time() {
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;

    // Half a year at the benchmark should absorb half of it (175bps).
    v.cached_nav_usdc = 1_017_500_000;
    v.accrue_perf_fees(T0 + YEAR / 2);
    assert_eq!(v.pending_perf_fees_usdc, 0);

    // ...and the ratchet accumulates across calls rather than restarting.
    v.cached_nav_usdc = 1_035_000_000;
    v.accrue_perf_fees(T0 + YEAR);
    assert_eq!(v.pending_perf_fees_usdc, 0);
}

#[test]
fn hurdle_never_ratchets_backwards_on_a_clock_regression() {
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0 + YEAR;
    let before = v.hwm_share_price_1e9;
    v.accrue_perf_fees(T0); // `now` behind the stored timestamp
    assert_eq!(v.hwm_share_price_1e9, before);
}

#[test]
fn hurdle_gap_is_capped_so_underperformance_is_recoverable() {
    // Five flat years. Uncapped, the benchmark would sit ~18.8% over the share
    // price and no plausible recovery would ever pay a fee again.
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;
    for y in 1..=5 {
        v.accrue_perf_fees(T0 + YEAR * y);
    }
    // Capped at MAX_HURDLE_GAP_BPS (5%) over the $1.00 gross price.
    assert_eq!(v.hwm_share_price_1e9, 1_050_000_000);
    assert_eq!(v.pending_perf_fees_usdc, 0);

    // ...and a recovery year now actually clears the bar. Uncapped it would not.
    v.cached_nav_usdc = 1_200_000_000;
    v.accrue_perf_fees(T0 + YEAR * 6);
    assert!(v.pending_perf_fees_usdc > 0);
}

#[test]
fn a_transient_hurdle_spike_cannot_open_an_unbounded_gap() {
    // Lending spikes; the operator raises the hurdle to 20%/yr and leaves it
    // there for two years before reverting. The damage must stay bounded.
    let mut v = tv();
    v.hurdle_apr_bps = 2_000;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;
    v.accrue_perf_fees(T0 + YEAR * 2);
    assert_eq!(v.hwm_share_price_1e9, 1_050_000_000); // 5%, not 44%

    // Reverting the hurdle leaves a gap the vault can actually earn back.
    v.hurdle_apr_bps = 350;
    v.cached_nav_usdc = 1_100_000_000;
    v.accrue_perf_fees(T0 + YEAR * 2 + 1);
    assert!(v.pending_perf_fees_usdc > 0);
}

#[test]
fn the_cap_does_not_bind_while_the_vault_keeps_up() {
    // A vault earning exactly the benchmark never approaches the cap — the gap
    // only opens on UNDERperformance, so the cap must be inert in normal life.
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;
    let mut nav = 1_000_000_000f64;
    for y in 1..=5 {
        nav *= 1.035;
        v.cached_nav_usdc = nav as u64;
        v.accrue_perf_fees(T0 + YEAR * y);
    }
    assert_eq!(v.pending_perf_fees_usdc, 0);
    // Benchmark tracked the price up to ~1.188 — far past the 1.05 a capped-out
    // vault would have been stuck at.
    assert!(
        v.hwm_share_price_1e9 > 1_180_000_000,
        "hwm={}",
        v.hwm_share_price_1e9
    );
}

// ── collect_fees and the high-water mark ───────────────────────────────────
//
// `collect_fees` used to re-anchor the HWM to the post-collection gross price.
// That is correct when collecting at a high, but `pending_perf_fees_usdc`
// survives a drawdown (only collection zeroes it), so collecting DURING a dip
// dropped the HWM to the bottom of the dip and re-charged the entire recovery.
// It now steps the HWM down by the per-share payout instead.
//
// These mirror the real handler: accrue, pay the fee out of `cached_nav`, zero
// pending, adjust the HWM.

/// Mirror of `collect_fees`' state transition (admin.rs).
fn collect(v: &mut Vault) -> u64 {
    v.accrue_perf_fees(0);
    let fee = v.pending_perf_fees_usdc;
    if fee == 0 { return 0; }
    v.cached_nav_usdc -= fee;
    v.pending_perf_fees_usdc = 0;
    let per_share = (fee as u128 * 1_000_000_000 / v.total_shares as u128) as u64;
    v.hwm_share_price_1e9 = v.hwm_share_price_1e9.saturating_sub(per_share);
    fee
}

#[test]
fn collecting_at_a_high_leaves_price_and_hwm_equal() {
    // The unchanged case: both forms of the update agree here.
    let mut v = tv();
    deposit(&mut v, 1_000_000_000);
    v.cached_nav_usdc = 1_100_000_000;
    assert!(collect(&mut v) > 0);
    assert_eq!(
        v.hwm_share_price_1e9,
        v.gross_share_price_1e9(),
        "collecting at a high should leave the bar at the price"
    );
}

#[test]
fn a_dip_and_recovery_is_not_charged_twice() {
    // The regression. 1.00 -> 1.10 (fee) -> 1.00 -> collect -> back to 1.10.
    // The recovery retraces ground already paid for, so it must be free.
    let mut v = tv();
    deposit(&mut v, 1_000_000_000);

    v.cached_nav_usdc = 1_100_000_000;
    v.accrue_perf_fees(0);
    let first = v.pending_perf_fees_usdc;
    assert!(first > 0);

    v.cached_nav_usdc = 1_000_000_000; // dip, fee still owed
    let collected = collect(&mut v);
    assert_eq!(collected, first, "the dip must not add fee");

    // Recover to the same gross level, less what the payout removed.
    v.cached_nav_usdc = 1_100_000_000 - first;
    v.accrue_perf_fees(0);
    assert_eq!(
        v.pending_perf_fees_usdc, 0,
        "recovery to a previously-charged high must be free, got {}",
        v.pending_perf_fees_usdc
    );
}

#[test]
fn collection_preserves_the_hurdle_gap() {
    // The hurdle's accumulated benchmark must also survive collection.
    let mut v = tv();
    v.hurdle_apr_bps = 350;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;

    v.cached_nav_usdc = 1_100_000_000;
    v.accrue_perf_fees(T0);
    v.cached_nav_usdc = 1_000_000_000;
    v.accrue_perf_fees(T0 + YEAR);

    let gap_before = v.hwm_share_price_1e9 - v.gross_share_price_1e9();
    collect(&mut v);
    let gap_after = v.hwm_share_price_1e9 - v.gross_share_price_1e9();
    assert_eq!(
        gap_before, gap_after,
        "the benchmark gap must survive collection: {} -> {}",
        gap_before, gap_after
    );
}

#[test]
fn the_hwm_never_rises_on_collection() {
    // Monotonicity in the other direction: collection only ever lowers the bar
    // by what left, never raises it.
    let mut v = tv();
    deposit(&mut v, 1_000_000_000);
    v.cached_nav_usdc = 1_500_000_000;
    v.accrue_perf_fees(0);
    let before = v.hwm_share_price_1e9;
    collect(&mut v);
    assert!(v.hwm_share_price_1e9 <= before);
}

// ── The hurdle must not depend on how often anyone cranks ──────────────────
//
// `settle` is permissionless, and the ratchet truncates to whole 1e9-scale
// units. Before HURDLE_MIN_ACCRUAL_SECONDS, a one-second crank delivered only
// 78.8% of the intended annual hurdle while a one-minute crank delivered 101.4%
// — and under-delivering the hurdle increases fees.

/// Run a year of accruals at `cadence`, returning the delivered ratchet.
fn ratchet_over_a_year(cadence: i64) -> u64 {
    let mut v = tv();
    v.hurdle_apr_bps = 400;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0;
    v.perf_fee_bps = 0; // isolate the ratchet from fee crystallization
    let mut t = 0i64;
    while t < YEAR {
        t = (t + cadence).min(YEAR);
        v.accrue_perf_fees(T0 + t);
    }
    v.hwm_share_price_1e9 - 1_000_000_000
}

#[test]
fn the_ratchet_is_insensitive_to_crank_cadence() {
    let intended = 40_000_000u64; // 4% of 1e9
    let once = ratchet_over_a_year(YEAR);
    for (cadence, label) in [(1, "1s"), (10, "10s"), (60, "1min"), (3600, "1hr"), (86_400, "1day")] {
        let got = ratchet_over_a_year(cadence);
        let pct = got as f64 / intended as f64 * 100.0;
        println!("  {label:>5} cadence -> {got:>12} ({pct:.2}% of intended)");
        assert!(
            (99.0..=103.0).contains(&pct),
            "{label} cadence delivered {pct:.2}% of the intended hurdle"
        );
        // And every cadence must agree with the single-call case to within 3%.
        let spread = (got as f64 - once as f64).abs() / once as f64 * 100.0;
        assert!(spread < 3.0, "{label} differs from a single call by {spread:.2}%");
    }
}

#[test]
fn a_sub_hour_interval_is_banked_not_discarded() {
    // Ten six-minute calls must ratchet the same as one hour-long one, rather
    // than truncating each interval to nothing.
    let mut fast = tv();
    let mut slow = tv();
    for v in [&mut fast, &mut slow] {
        v.hurdle_apr_bps = 400;
        v.perf_fee_bps = 0;
    }
    deposit(&mut fast, 1_000_000_000);
    deposit(&mut slow, 1_000_000_000);
    fast.last_fee_accrual_ts = T0;
    slow.last_fee_accrual_ts = T0;

    for i in 1..=10 {
        fast.accrue_perf_fees(T0 + i * 360);
    }
    slow.accrue_perf_fees(T0 + 3_600);
    assert_eq!(
        fast.hwm_share_price_1e9, slow.hwm_share_price_1e9,
        "sub-hour intervals must accumulate, not vanish"
    );
}

#[test]
fn holding_the_clock_does_not_let_it_run_backwards() {
    // A clock regression must leave the anchor at the later timestamp.
    let mut v = tv();
    v.hurdle_apr_bps = 400;
    deposit(&mut v, 1_000_000_000);
    v.last_fee_accrual_ts = T0 + YEAR;
    v.accrue_perf_fees(T0);
    assert_eq!(v.last_fee_accrual_ts, T0 + YEAR, "anchor must not move backwards");
}

// ─── Margin ceiling (add_margin) ────────────────────────────────────────────
//
// v1 ships one instruction that moves collateral to Phoenix and none that moves
// it back (see the scope rule in lib.rs), so the guard that matters is the
// ceiling on how much can go. `add_margin` can't be exercised without a live
// perp position, so the arithmetic it gates on lives on `Vault` and is pinned
// here instead.

#[test]
fn margin_cap_is_half_of_effective_nav() {
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000; // $1,000
    assert_eq!(v.margin_cap_usdc(), 500_000_000);
}

#[test]
fn margin_cap_tracks_effective_not_gross_nav() {
    // The cap must be computed on money the vault actually still owns. Fees
    // owed and queued withdrawals are already spoken for; letting them inflate
    // the cap would let the keeper post other people's money as margin.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.queue_pending_usdc = 200_000_000;
    v.pending_perf_fees_usdc = 100_000_000;
    assert_eq!(v.effective_nav_usdc(), 700_000_000);
    assert_eq!(v.margin_cap_usdc(), 350_000_000);
}

#[test]
fn margin_cap_leaves_room_to_defend_a_position() {
    // The whole point of add_margin is topping up INTO an adverse move. At the
    // ~9% entry margin, a 30% adverse move needs roughly 9% + 27% = 36% of NAV
    // posted. The cap has to sit above that or it blocks the defence.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    let needed = 360_000_000u64; // 36% of NAV
    assert!(
        v.margin_cap_usdc() > needed,
        "cap {} must exceed the {} a 30% adverse move needs",
        v.margin_cap_usdc(),
        needed
    );
}

// ─── Two-tier buffer ────────────────────────────────────────────────────────
//
// The buffer used to be held entirely as raw USDC, which left ~10% of NAV
// earning nothing. It is now split: a small raw tranche funds instant
// redemption, the rest is lent. `spendable_idle_usdc` is what keeps the split
// honest — lending must not starve deployment, and deployment must not eat the
// raw tranche.

#[test]
fn spendable_idle_matches_the_old_rule_when_nothing_is_lent() {
    // Backward-compat guard. With usdc_lent_kamino == 0 the total-buffer limb
    // is exactly `idle - liquidity_buffer_target()`, i.e. the pre-split rule.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000; // 1,000 USDC
    v.liquidity_buffer_bps = 1_000;    // 10% = 100
    v.instant_buffer_bps = 200;        // 2%  = 20
    v.usdc_lent_kamino = 0;

    let idle = 1_000_000_000u64;
    assert_eq!(
        v.spendable_idle_usdc(idle),
        idle - v.liquidity_buffer_target(),
        "with nothing lent this must reduce to the old behaviour exactly"
    );
}

#[test]
fn lent_usdc_counts_toward_the_buffer_so_lending_does_not_starve_deployment() {
    // 1,000 NAV, 100 buffer target, 20 raw floor. Keeper has lent 90, leaving
    // 910 idle. Total buffer = 910 + 90, far above target, so the instant limb
    // binds and 890 is spendable — not 810, which is what ignoring the lent
    // balance would have given.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.liquidity_buffer_bps = 1_000;
    v.instant_buffer_bps = 200;
    v.usdc_lent_kamino = 90_000_000;

    let idle = 910_000_000u64;
    assert_eq!(v.spendable_idle_usdc(idle), idle - v.instant_buffer_target());
}

#[test]
fn total_buffer_limb_binds_when_little_is_lent() {
    // Only 10 lent against a 100 target, so the vault must keep 90 idle to make
    // the buffer whole. That is tighter than the 20 raw floor, so it wins.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.liquidity_buffer_bps = 1_000;
    v.instant_buffer_bps = 200;
    v.usdc_lent_kamino = 10_000_000;

    let idle = 500_000_000u64;
    // idle + lent - target = 500 + 10 - 100 = 410
    assert_eq!(v.spendable_idle_usdc(idle), 410_000_000);
    assert!(v.spendable_idle_usdc(idle) < idle - v.instant_buffer_target());
}

#[test]
fn spendable_idle_never_exceeds_idle_and_never_underflows() {
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.liquidity_buffer_bps = 1_000;
    v.instant_buffer_bps = 200;
    // Absurdly over-lent: the total limb would allow more than exists on hand.
    v.usdc_lent_kamino = 5_000_000_000;
    assert_eq!(v.spendable_idle_usdc(1_000_000), 0, "capped by the raw floor");

    // Idle below both floors must yield zero, not wrap.
    v.usdc_lent_kamino = 0;
    assert_eq!(v.spendable_idle_usdc(1), 0);
    assert_eq!(v.spendable_idle_usdc(0), 0);
}

#[test]
fn instant_target_is_a_slice_of_the_buffer() {
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.liquidity_buffer_bps = 1_000;
    v.instant_buffer_bps = 200;
    assert!(v.instant_buffer_target() < v.liquidity_buffer_target());
    assert_eq!(v.instant_buffer_target(), 20_000_000);
    assert_eq!(v.liquidity_buffer_target(), 100_000_000);
}

#[test]
fn an_unmigrated_vault_keeps_its_whole_buffer_raw() {
    // instant_buffer_bps came out of reserved space, which is zero-filled on every
    // vault initialized before the field existed. If 0 were taken literally,
    // lend_idle_usdc could drain the buffer to nothing and withdraw_instant
    // would have no raw USDC to pay from. 0 must therefore mean "unconfigured"
    // and fall back to the full buffer — the pre-split behaviour.
    let mut v = tv();
    v.cached_nav_usdc = 1_000_000_000;
    v.liquidity_buffer_bps = 1_000;
    v.instant_buffer_bps = 0; // as an upgraded-in-place vault deserializes

    assert_eq!(
        v.instant_buffer_target(),
        v.liquidity_buffer_target(),
        "an unmigrated vault must keep the entire buffer raw"
    );

    // And lending therefore cannot draw below the full buffer, exactly as before.
    let idle = 1_000_000_000u64;
    assert_eq!(v.spendable_idle_usdc(idle), idle - v.liquidity_buffer_target());
}

// ─── Permissionless reduction bound ──────────────────────────────────────────

#[cfg(test)]
mod permissionless_reduce_tests {
    use crate::state::{max_lots_for_collateral, max_permissionless_reduce_lots};

    const LOT: u64 = 1_000_000; // 0.001 SOL
    const PX: u64 = 20_000_000_000; // $200, 1e8

    #[test]
    fn a_stranger_may_close_only_what_restores_the_entry_ratio() {
        // 1,000 lots at $200 = $200 notional; $10 collateral is 500bp health,
        // under a 900bp entry ratio. Restoring to 900bp supports 555 lots, so
        // 445 may be closed -- not the whole 1,000.
        let allowed = max_permissionless_reduce_lots(10_000_000, 1_000, LOT, PX, 900);
        let supported = max_lots_for_collateral(10_000_000, 900, LOT, PX);
        assert_eq!(allowed, 1_000 - supported);
        assert!(allowed < 1_000, "a stranger must not be able to unwind the book");
    }

    #[test]
    fn closing_the_allowed_amount_actually_reaches_the_target() {
        let (coll, lots, target) = (10_000_000i64, 1_000u64, 900u16);
        let allowed = max_permissionless_reduce_lots(coll, lots, LOT, PX, target);
        let remaining = lots - allowed;
        // health after = collateral / (remaining * lot value), in bps
        let notional = (remaining as u128) * (LOT as u128) * (PX as u128) / 100_000_000_000u128;
        let health = (coll as u128) * 10_000 / notional.max(1);
        assert!(health >= target as u128, "restoring must actually reach the target");
    }

    #[test]
    fn a_healthy_position_yields_no_permissionless_room() {
        // Already above the entry ratio: nothing to defend, so nothing allowed.
        assert_eq!(max_permissionless_reduce_lots(100_000_000, 100, LOT, PX, 900), 0);
    }

    #[test]
    fn collateral_wiped_out_permits_a_full_unwind() {
        // With no collateral there is no ratio to restore -- closing everything
        // IS the defence, so the bound must not block it.
        assert_eq!(max_permissionless_reduce_lots(0, 1_000, LOT, PX, 900), 1_000);
    }

    #[test]
    fn an_unset_target_does_not_block_the_defence() {
        assert_eq!(max_permissionless_reduce_lots(10_000_000, 1_000, LOT, PX, 0), 1_000);
    }
}

mod open_and_add {
    use super::*;

    #[test]
    fn opening_from_idle_starts_the_position_and_the_dwell_clock() {
        let mut v = tv();
        v.position_mode = PositionMode::Idle;
        v.usdc_margin_posted = 7; // residue from a prior cycle must not survive
        v.record_open(-1_000, 400, 50).unwrap();
        assert_eq!(v.position_mode, PositionMode::Normal);
        assert_eq!(v.position_base_amount, -1_000);
        assert_eq!(v.usdc_margin_posted, 400);
        assert_eq!(v.last_mode_change_ts, 50);
    }

    #[test]
    fn adding_accumulates_margin_and_leaves_the_dwell_clock_alone() {
        let mut v = tv();
        v.position_mode = PositionMode::Normal;
        v.position_base_amount = -1_000;
        v.usdc_margin_posted = 400;
        v.last_mode_change_ts = 50;
        // The venue now holds the old short plus the new one.
        v.record_open(-1_500, 200, 900).unwrap();
        assert_eq!(v.position_mode, PositionMode::Normal);
        assert_eq!(v.position_base_amount, -1_500, "booked from the venue total");
        assert_eq!(v.usdc_margin_posted, 600, "margin adds, never overwrites");
        assert_eq!(v.last_mode_change_ts, 50, "an add is not a mode change");
    }

    #[test]
    fn the_size_cap_applies_to_the_total_short_when_adding() {
        let mut v = tv();
        v.max_position_base_lots = 1_500;
        v.position_mode = PositionMode::Normal;
        v.position_base_amount = -1_000;
        assert!(v.short_within_size_cap(500));
        assert!(!v.short_within_size_cap(501), "1_000 held + 501 new exceeds 1_500");
    }

    #[test]
    fn from_idle_the_size_cap_sees_only_the_new_order() {
        let mut v = tv();
        v.max_position_base_lots = 1_500;
        v.position_mode = PositionMode::Idle;
        v.position_base_amount = -40; // close residue does not count against an open
        assert!(v.short_within_size_cap(1_500));
        assert!(!v.short_within_size_cap(1_501));
    }

    #[test]
    fn a_zero_cap_is_disabled() {
        let mut v = tv();
        v.position_mode = PositionMode::Normal;
        v.position_base_amount = -1_000_000;
        assert!(v.short_within_size_cap(u64::MAX));
    }
}
