//! Oracle utilities for ksUSD.
//!
//! Reads Pyth Pull Oracle PriceUpdateV2 accounts. We accept accounts owned by
//! EITHER the receiver program (`rec5EKMGg6…`) OR the push-oracle program
//! (`pythWSn…`) — the receiver creates accounts directly, the push-oracle
//! program creates sponsored canonical accounts (e.g. the always-fresh shard-0
//! accounts at `7UVimffx…` for SOL/USD). Both encode PriceUpdateV2 the same
//! way, so the only structural difference is the owner. Restricting to one or
//! the other would force keepers to either post their own updates per call
//! (expensive) or skip mainnet sponsorship — we want both paths.
//!
//! Feed IDs are hardcoded (mainnet-correct) and verified against
//! https://docs.pyth.network/price-feeds/price-feeds.
//!
//! Sponsored canonical pull-oracle accounts (shard 0):
//!   - SOL/USD     : 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE
//!   - jitoSOL/USD : AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g
//!
//! Both are PDAs of the push-oracle program with seeds `[shard_le(2), feed_id(32)]`.

use anchor_lang::prelude::*;
use borsh::BorshDeserialize;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::errors::KsusdError;

/// Pyth Solana Receiver program (creates user-posted price updates).
const PYTH_RECEIVER_PROGRAM_ID: Pubkey =
    pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Pyth push-oracle program (creates sponsored canonical price feed accounts).
const PYTH_PUSH_ORACLE_PROGRAM_ID: Pubkey =
    pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// Anchor discriminator for `PriceUpdateV2`. Both producer programs write it,
/// and checking it stops a differently-shaped account owned by the same program
/// from being reinterpreted as a price.
const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

/// Max age (seconds) for a price used to VALUE the book: `attest_nav`'s ±50%
/// sanity band, and the jitoSOL leg's mark in `open_position` / `close_position`.
///
/// Sized to the sponsored jitoSOL/USD feed's measured cadence. That account
/// (`AxaxyeDT…`) is written roughly ONCE AN HOUR, not once a minute — verified
/// 2026-08-21 by polling it for 35 minutes while `publish_time` never moved and
/// SOL/USD refreshed every ~20-60s. Under the old single 300s bound every
/// `attest_nav`, `open_position` and `close_position` would have reverted
/// `StaleOracle` roughly 95% of the time on mainnet.
///
/// An hour-old mark is harmless for these uses: they are a ±50% band and a
/// position-sizing input, not a threshold decision. The tight bound below is
/// what protects the one comparison that IS a threshold decision.
pub const MAX_ORACLE_AGE_VALUATION: i64 = 3_600;

/// Max age (seconds) for a price feeding the DEPEG comparison, which fires on a
/// 5% difference and must never run on an old mark.
///
/// The keeper keeps this satisfiable by refreshing the canonical account itself
/// — `update_price_feed` on the push-oracle program takes only a payer signer,
/// so it is permissionless (`scripts/lib/pyth.ts`). When it is NOT satisfiable
/// the guard is skipped, never faked: `settle` already treats an unreadable
/// oracle as "no opinion" rather than latching a pause (audit finding F5), and
/// `open_position` refuses to enter at all.
pub const MAX_ORACLE_AGE_DEPEG: i64 = 300;

/// Max gap between the two feeds' publish times in the depeg comparison.
///
/// The guard divides jitoSOL/USD by SOL/USD, so feeds of different vintages
/// manufacture a depeg out of nothing but a SOL move. With the hourly jitoSOL
/// mark against a fresh SOL mark, a 6% SOL RALLY drags the computed ratio to
/// 1.2291 against a 5% floor of 1.2323 — a trip, on a perfectly healthy peg,
/// which `settle` would latch as `paused = true` until an admin cleared it.
/// Requiring both marks to be near-contemporaneous removes that entirely.
pub const MAX_ORACLE_SKEW: i64 = 120;

/// Max confidence interval as bps of price (2%).
pub const MAX_CONFIDENCE_BPS: u64 = 200;

/// SOL/USD Pyth pull-oracle feed ID.
pub const SOL_USD_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];

/// jitoSOL/USD Pyth pull-oracle feed ID.
///
/// This is a MARKET price feed (`asset_type: "Crypto"` in Pyth's registry), not
/// a redemption rate. A liquidity discount on jitoSOL therefore flows straight
/// into NAV via `attest_nav` — it is not a paper loss deferred until sale.
pub const JITOSOL_USD_FEED_ID: [u8; 32] = [
    0x67, 0xbe, 0x9f, 0x51, 0x9b, 0x95, 0xcf, 0x24, 0x33, 0x88, 0x01, 0x05, 0x1f, 0x9a, 0x80, 0x8e,
    0xff, 0x0a, 0x57, 0x8c, 0xcb, 0x38, 0x8d, 0xb7, 0x3b, 0x7f, 0x6f, 0xe1, 0xde, 0x01, 0x9f, 0xfb,
];

/// SPL Stake Pool program — owner of the Jito stake pool account.
pub const SPL_STAKE_POOL_PROGRAM_ID: Pubkey =
    pubkey!("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");

/// Jito stake pool account (mainnet). The authoritative source of the
/// jitoSOL/SOL redemption rate: `total_lamports / pool_token_supply`.
///
/// Read directly rather than via Pyth's `Crypto.JITOSOL/SOL.RR` feed, which
/// exists in Hermes but has **no sponsored on-chain account** — using it would
/// force every `settle` caller to post a price update first, and `settle` is
/// permissionless. The pool is what Pyth derives that feed from anyway; read
/// live 2026-08-05 the two agreed to 9 decimal places (1.294228268).
pub const JITO_STAKE_POOL: Pubkey =
    pubkey!("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

/// Byte offsets into `SPL StakePool`: 1 (account_type) + 8x32 (pubkeys)
/// + 1 (withdraw bump) = 258, then two consecutive u64s.
const SP_TOTAL_LAMPORTS_OFFSET: usize = 258;
const SP_POOL_TOKEN_SUPPLY_OFFSET: usize = 266;

/// Validate a PriceUpdateV2 account and return `(price scaled to 1e8,
/// publish_time)`. `max_age` is the caller's freshness requirement — valuation
/// reads and the depeg comparison want very different bounds, and the publish
/// time comes back so the depeg path can also bound the SKEW between its two
/// feeds.
///
/// There is one implementation. There used to be a devnet stub returning a flat
/// $100/$108, and under it this function was never called at all — which is how
/// a total failure of the real reader survived a green perp round-trip for
/// months. A build that cannot read a price is not a build worth having.
fn read_price_at(
    oracle_account: &AccountInfo,
    expected_feed_id: &[u8; 32],
    max_age: i64,
) -> Result<(u64, i64)> {
    // Owner must be one of the two known PriceUpdateV2 producers.
    let owner = *oracle_account.owner;
    require!(
        owner == PYTH_RECEIVER_PROGRAM_ID || owner == PYTH_PUSH_ORACLE_PROGRAM_ID,
        KsusdError::StaleOracle
    );

    let data = oracle_account.data.borrow();
    require!(data.len() > 8, KsusdError::StaleOracle);
    require!(
        data[..8] == PRICE_UPDATE_V2_DISCRIMINATOR,
        KsusdError::StaleOracle
    );

    // `deserialize`, NOT `try_from_slice`.
    //
    // borsh 0.10's `try_from_slice` errors unless it consumes the whole input,
    // and a real PriceUpdateV2 account never lets it. Anchor sizes the account
    // for the LARGEST `verification_level` variant — `Partial { num_signatures:
    // u8 }`, two bytes — while every account Pyth actually publishes is `Full`,
    // which borsh writes as one. So the account is 134 bytes and holds 133 of
    // struct, and `try_from_slice` rejected all of them with "Not all bytes
    // read". Under `--features devnet` the stub reader hid this; the mainnet
    // build could not read a single Pyth account. `pyth_layout_tests` below
    // pins the real bytes so this cannot regress.
    let price_update = PriceUpdateV2::deserialize(&mut &data[8..])
        .map_err(|_| KsusdError::StaleOracle)?;

    require!(
        price_update.price_message.feed_id == *expected_feed_id,
        KsusdError::StaleOracle
    );

    require!(max_age >= 0, KsusdError::InvalidParams);
    let clock = Clock::get()?;
    let price_data = price_update
        .get_price_no_older_than(
            &clock,
            max_age as u64,
            &price_update.price_message.feed_id,
        )
        .map_err(|_| KsusdError::StaleOracle)?;

    require!(price_data.price > 0, KsusdError::StaleOracle);
    require!(
        confidence_bps(price_data.conf, price_data.price)? <= MAX_CONFIDENCE_BPS,
        KsusdError::OracleConfidenceExceeded
    );

    Ok((
        scale_price_1e8(price_data.price, price_data.exponent)?,
        price_data.publish_time,
    ))
}

/// Confidence interval as bps of price. Split out so it is unit-testable.
pub fn confidence_bps(conf: u64, price: i64) -> Result<u64> {
    require!(price != 0, KsusdError::StaleOracle);
    Ok((conf as u128)
        .checked_mul(10_000)
        .and_then(|x| x.checked_div(price.unsigned_abs() as u128))
        .ok_or(KsusdError::MathOverflow)? as u64)
}

/// Rescale a Pyth `price × 10^exponent` USD quote to a fixed 1e8 scale. Split
/// out so it is unit-testable — the reader itself needs an `AccountInfo` and a
/// `Clock`, neither of which exists in a host test.
pub fn scale_price_1e8(price: i64, exponent: i32) -> Result<u64> {
    if exponent == -8 {
        require!(price > 0, KsusdError::StaleOracle);
        return Ok(price as u64);
    }
    let scale_adjustment = 8_i32
        .checked_add(exponent)
        .ok_or(KsusdError::MathOverflow)?;
    require!(scale_adjustment.abs() <= 18, KsusdError::MathOverflow);
    let scaled = if scale_adjustment >= 0 {
        let mult = 10_i128.pow(scale_adjustment as u32);
        (price as i128)
            .checked_mul(mult)
            .ok_or(KsusdError::MathOverflow)?
    } else {
        let div = 10_i128.pow(scale_adjustment.unsigned_abs());
        (price as i128)
            .checked_div(div)
            .ok_or(KsusdError::MathOverflow)?
    };
    require!(scaled > 0, KsusdError::StaleOracle);
    require!(scaled <= u64::MAX as i128, KsusdError::MathOverflow);
    Ok(scaled as u64)
}

/// Both marks in the depeg comparison must be near-contemporaneous. See
/// `MAX_ORACLE_SKEW`.
pub fn skew_within_bound(a_publish_ts: i64, b_publish_ts: i64) -> bool {
    a_publish_ts.saturating_sub(b_publish_ts).saturating_abs() <= MAX_ORACLE_SKEW
}

/// Read SOL/USD price (1e8 scale) for VALUATION. Not tight enough for the depeg
/// comparison — that path calls `read_price_at` with the depeg bound directly.
pub fn read_sol_usd_1e8(oracle_account: &AccountInfo) -> Result<u64> {
    Ok(read_price_at(oracle_account, &SOL_USD_FEED_ID, MAX_ORACLE_AGE_VALUATION)?.0)
}

/// Read jitoSOL/USD price (1e8 scale) for VALUATION. Same caveat.
pub fn read_jitosol_usd_1e8(oracle_account: &AccountInfo) -> Result<u64> {
    Ok(read_price_at(oracle_account, &JITOSOL_USD_FEED_ID, MAX_ORACLE_AGE_VALUATION)?.0)
}

/// Read jitoSOL/USD (1e8 scale) at the TIGHT bound, for deriving an execution
/// floor on a swap that is about to happen.
///
/// A floor is `expected × (1 − max_swap_slippage_bps)`, and 50 bps is the
/// configured budget. That budget is for market impact — it cannot also absorb
/// the gap between an old mark and the price the AMM is quoting right now. A
/// mark an hour behind a market that moved 1% blows the whole budget, and the
/// swap fails `SlippageExceeded`: a true statement about the floor, and a
/// completely misleading one about what went wrong.
///
/// So entry reads at the depeg bound and fails `StaleOracle` instead. Opening a
/// position is optional and can wait for the keeper's next feed refresh; the
/// EXIT paths (`close_position`, `emergency_close`) deliberately keep the loose
/// bound, because an unreadable oracle must never be the reason a vault cannot
/// unwind.
pub fn read_jitosol_usd_1e8_for_execution(oracle_account: &AccountInfo) -> Result<u64> {
    Ok(read_price_at(oracle_account, &JITOSOL_USD_FEED_ID, MAX_ORACLE_AGE_DEPEG)?.0)
}

/// Read the jitoSOL/SOL redemption rate from the Jito stake pool, scaled 1e9
/// to match `jitosol_sol_ratio_1e9`. Healthy values exceed 1.0 and rise each
/// epoch as staking rewards accrue.
pub fn read_jitosol_sol_rr_1e9(stake_pool: &AccountInfo) -> Result<u64> {
    require!(stake_pool.key() == JITO_STAKE_POOL, KsusdError::InvalidParams);
    require!(
        *stake_pool.owner == SPL_STAKE_POOL_PROGRAM_ID,
        KsusdError::InvalidParams
    );
    let data = stake_pool.data.borrow();
    require!(
        data.len() >= SP_POOL_TOKEN_SUPPLY_OFFSET + 8,
        KsusdError::StaleOracle
    );
    let total_lamports = u64::from_le_bytes(
        data[SP_TOTAL_LAMPORTS_OFFSET..SP_TOTAL_LAMPORTS_OFFSET + 8]
            .try_into()
            .map_err(|_| KsusdError::StaleOracle)?,
    );
    let pool_token_supply = u64::from_le_bytes(
        data[SP_POOL_TOKEN_SUPPLY_OFFSET..SP_POOL_TOKEN_SUPPLY_OFFSET + 8]
            .try_into()
            .map_err(|_| KsusdError::StaleOracle)?,
    );
    require!(pool_token_supply > 0, KsusdError::StaleOracle);

    let rr = (total_lamports as u128)
        .checked_mul(1_000_000_000)
        .ok_or(KsusdError::MathOverflow)?
        / pool_token_supply as u128;

    // Below 1.0 means the pool holds less SOL than was staked into it, which
    // only slashing or a pool bug causes. Reject rather than trust it as the
    // depeg baseline — a corrupted-low rate would move the floor DOWN and
    // disarm the guard exactly when it matters.
    require!(rr >= 1_000_000_000, KsusdError::StaleOracle);
    u64::try_from(rr).map_err(|_| KsusdError::MathOverflow.into())
}

/// Compute jitoSOL/SOL ratio scaled 1e9. Healthy: ≥ 1.0 (jitoSOL appreciates).
pub fn jitosol_sol_ratio_1e9(jitosol_usd_1e8: u64, sol_usd_1e8: u64) -> Result<u64> {
    require!(sol_usd_1e8 > 0, KsusdError::StaleOracle);
    let ratio = (jitosol_usd_1e8 as u128)
        .checked_mul(1_000_000_000)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(sol_usd_1e8 as u128)
        .ok_or(KsusdError::MathOverflow)?;
    Ok(ratio.min(u64::MAX as u128) as u64)
}

/// Returns `Ok(true)` if jitoSOL has genuinely depegged (ratio below
/// `1.0 − depeg_bps`), `Ok(false)` if it's healthy, and `Err(..)` only when the
/// oracle itself is unreadable (stale, wide confidence, bad data). This lets
/// callers distinguish "the asset broke" from "we can't read the price right
/// now" — critical for the permissionless `settle` crank, which must NOT
/// latch a global pause on transient oracle noise (audit finding F5).
pub fn check_jitosol_depeg(
    jitosol_oracle: &AccountInfo,
    sol_oracle: &AccountInfo,
    jitosol_sol_rr_oracle: &AccountInfo,
    depeg_bps: u16,
) -> Result<bool> {
    // Both marks at the TIGHT bound, and near-contemporaneous. Failing either is
    // an `Err`, which every caller already reads as "no opinion": `settle` skips
    // the guard rather than latching a pause, `open_position` refuses to enter.
    let (jit, jit_ts) = read_price_at(jitosol_oracle, &JITOSOL_USD_FEED_ID, MAX_ORACLE_AGE_DEPEG)?;
    let (sol, sol_ts) = read_price_at(sol_oracle, &SOL_USD_FEED_ID, MAX_ORACLE_AGE_DEPEG)?;
    require!(skew_within_bound(jit_ts, sol_ts), KsusdError::StaleOracle);
    let market_1e9 = jitosol_sol_ratio_1e9(jit, sol)?;

    // Measure the discount against the REDEMPTION RATE, not against 1.0.
    //
    // jitoSOL accrues staking rewards, so its fair value in SOL is above 1.0 and
    // climbs every epoch — 1.294 as of Aug 2026. The old form compared the market
    // ratio to `1.0 - depeg_bps`, which meant `lst_depeg_bps = 500`, documented
    // everywhere as a 5% trigger, actually required a **26.6% collapse** from fair
    // value. Worse, it decayed: at ~7%/yr accrual the same parameter needed 31%
    // after a year and 40% after three. The guard could not have fired on the
    // liquidity depeg it exists to catch.
    //
    // Against the redemption rate the threshold means what its name says, and
    // stays correct as the rate climbs.
    let rr_1e9 = read_jitosol_sol_rr_1e9(jitosol_sol_rr_oracle)?;
    is_depegged(market_1e9, rr_1e9, depeg_bps)
}

/// The depeg decision, separated from the oracle reads so it can be tested.
///
/// `market_1e9` is jitoSOL/SOL implied by the two USD feeds; `rr_1e9` is the
/// redemption rate. Depegged when the market ratio sits more than `depeg_bps`
/// BELOW the redemption rate.
pub fn is_depegged(market_1e9: u64, rr_1e9: u64, depeg_bps: u16) -> Result<bool> {
    let floor_1e9 = (rr_1e9 as u128)
        .checked_mul(10_000u128.saturating_sub(depeg_bps as u128))
        .ok_or(KsusdError::MathOverflow)?
        / 10_000;
    Ok((market_1e9 as u128) < floor_1e9)
}

#[cfg(test)]
mod depeg_tests {
    use super::*;

    // Live Pyth readings, 2026-08-05.
    const RR: u64 = 1_294_228_000; // jitoSOL/SOL redemption rate, 1.294228
    const MARKET: u64 = 1_293_452_000; // 96.291113 / 74.445068

    /// Ratio implied by a given discount off the redemption rate.
    fn at_discount(pct: f64) -> u64 {
        (RR as f64 * (1.0 - pct / 100.0)) as u64
    }

    #[test]
    fn healthy_market_is_not_depegged() {
        // The live 0.06% discount must not trip a 5% threshold.
        assert!(!is_depegged(MARKET, RR, 500).unwrap());
    }

    #[test]
    fn a_five_percent_discount_trips_a_five_percent_threshold() {
        // The whole point. Under the old fixed-1.0 baseline this returned false,
        // because 1.294 x 0.95 = 1.229 is still far above the 0.95 floor it used.
        assert!(is_depegged(at_discount(5.1), RR, 500).unwrap());
        assert!(!is_depegged(at_discount(4.9), RR, 500).unwrap());
    }

    #[test]
    fn the_old_fixed_baseline_would_have_missed_it() {
        // Reproduce the previous logic and show it stays silent through a 20% fall.
        let old_floor = 1_000_000_000u64 - (1_000_000_000u64 * 500 / 10_000); // 0.95
        let twenty_pct_down = at_discount(20.0);
        assert!(
            twenty_pct_down > old_floor,
            "old guard needed a collapse below {old_floor}; a 20% depeg only reaches {twenty_pct_down}"
        );
        assert!(is_depegged(twenty_pct_down, RR, 500).unwrap(), "new guard catches it");
    }

    #[test]
    fn the_threshold_holds_as_the_rate_accrues() {
        // Old behaviour decayed: 26.6% needed at launch, 40% after three years.
        // A 6% discount must trip a 5% threshold at every rate.
        let mut rr = RR;
        for _ in 0..5 {
            assert!(is_depegged((rr as f64 * 0.94) as u64, rr, 500).unwrap());
            assert!(!is_depegged((rr as f64 * 0.96) as u64, rr, 500).unwrap());
            rr = (rr as f64 * 1.07) as u64; // a year of staking accrual
        }
    }

    #[test]
    fn a_premium_is_never_a_depeg() {
        assert!(!is_depegged(RR + 50_000_000, RR, 500).unwrap());
    }

    #[test]
    fn zero_bps_trips_on_any_discount_but_not_at_par() {
        assert!(is_depegged(RR - 1, RR, 0).unwrap());
        assert!(!is_depegged(RR, RR, 0).unwrap());
    }
}

/// Raise `LstDepeg` on a genuine depeg (and propagate oracle-read errors). Used
/// by the strategy paths (`open_position`) that should hard-fail rather than
/// proceed when the price is either broken or unreadable.
pub fn require_no_jitosol_depeg(
    jitosol_oracle: &AccountInfo,
    sol_oracle: &AccountInfo,
    jitosol_sol_rr_oracle: &AccountInfo,
    depeg_bps: u16,
) -> Result<()> {
    require!(
        !check_jitosol_depeg(jitosol_oracle, sol_oracle, jitosol_sol_rr_oracle, depeg_bps)?,
        KsusdError::LstDepeg
    );
    Ok(())
}

#[cfg(test)]
mod freshness_tests {
    use super::*;

    /// Live SOL/USD reading, 2026-08-21: $93.564871_92 at exponent -8.
    const SOL_PRICE: i64 = 9_356_487_192;
    const SOL_CONF: u64 = 3_852_807;

    #[test]
    fn exponent_minus_eight_passes_through() {
        assert_eq!(scale_price_1e8(SOL_PRICE, -8).unwrap(), SOL_PRICE as u64);
    }

    #[test]
    fn other_exponents_rescale_to_1e8() {
        // $93.5648 expressed three ways must land on the same 1e8 figure.
        assert_eq!(scale_price_1e8(9_356_487, -5).unwrap(), 9_356_487_000);
        assert_eq!(scale_price_1e8(93_564_871_920, -9).unwrap(), SOL_PRICE as u64);
        assert_eq!(scale_price_1e8(93, 0).unwrap(), 9_300_000_000);
    }

    #[test]
    fn a_nonpositive_price_is_rejected_at_every_exponent() {
        assert!(scale_price_1e8(0, -8).is_err());
        assert!(scale_price_1e8(-1, -8).is_err());
        assert!(scale_price_1e8(-9_356_487, -5).is_err());
    }

    #[test]
    fn an_absurd_exponent_is_rejected_rather_than_wrapped() {
        assert!(scale_price_1e8(1, 40).is_err());
        assert!(scale_price_1e8(1, -40).is_err());
        assert!(scale_price_1e8(i64::MAX, 18).is_err());
    }

    #[test]
    fn confidence_reads_in_bps_of_price() {
        // 3_852_807 / 9_356_487_192 = 0.0412% = 4 bps.
        assert_eq!(confidence_bps(SOL_CONF, SOL_PRICE).unwrap(), 4);
        // The live jitoSOL mark was much wider — 40 bps — but still inside 200.
        assert_eq!(confidence_bps(49_511_390, 12_185_973_050).unwrap(), 40);
        assert!(confidence_bps(SOL_CONF, SOL_PRICE).unwrap() <= MAX_CONFIDENCE_BPS);
    }

    #[test]
    fn the_confidence_bound_is_the_documented_two_percent() {
        let price = 10_000_000_000i64;
        assert_eq!(confidence_bps(200_000_000, price).unwrap(), MAX_CONFIDENCE_BPS);
        assert!(confidence_bps(201_000_000, price).unwrap() > MAX_CONFIDENCE_BPS);
        // The bps figure truncates, so the true cutoff is "under 201 bps", not
        // "at most exactly 200". A hair over 2% still passes; that slack is one
        // part in ten thousand and is not worth rounding machinery.
        assert_eq!(confidence_bps(200_099_999, price).unwrap(), MAX_CONFIDENCE_BPS);
    }

    #[test]
    fn skew_is_symmetric_and_bounded() {
        assert!(skew_within_bound(1_787_363_429, 1_787_363_429));
        assert!(skew_within_bound(1_000_000, 1_000_000 + MAX_ORACLE_SKEW));
        assert!(skew_within_bound(1_000_000 + MAX_ORACLE_SKEW, 1_000_000));
        assert!(!skew_within_bound(1_000_000, 1_000_000 + MAX_ORACLE_SKEW + 1));
        assert!(!skew_within_bound(1_000_000 + MAX_ORACLE_SKEW + 1, 1_000_000));
    }

    #[test]
    fn skew_does_not_overflow_on_extreme_timestamps() {
        assert!(!skew_within_bound(i64::MAX, i64::MIN));
        assert!(!skew_within_bound(i64::MIN, i64::MAX));
    }

    /// The reason `MAX_ORACLE_SKEW` exists, in numbers.
    ///
    /// Live marks 2026-08-21: jitoSOL $121.860 (32 minutes old, its sponsored
    /// account only writes hourly), SOL $93.530 (fresh), redemption rate
    /// 1.297163. The peg is healthy. Then SOL rallies 6% while the jitoSOL
    /// account has not been written — and the guard, comparing a stale
    /// numerator to a fresh denominator, calls it a depeg.
    #[test]
    fn a_stale_numerator_against_a_fresh_denominator_fakes_a_depeg() {
        const RR: u64 = 1_297_163_492;
        let jitosol_1e8 = 12_186_000_000u64; // stale mark
        let sol_now_1e8 = 9_353_000_000u64;

        let healthy = jitosol_sol_ratio_1e9(jitosol_1e8, sol_now_1e8).unwrap();
        assert!(!is_depegged(healthy, RR, 500).unwrap(), "peg is fine right now");

        // Same stale jitoSOL mark, SOL up 6%.
        let sol_rallied = sol_now_1e8 * 106 / 100;
        let faked = jitosol_sol_ratio_1e9(jitosol_1e8, sol_rallied).unwrap();
        assert!(
            is_depegged(faked, RR, 500).unwrap(),
            "a 6% SOL rally against a stale jitoSOL mark reads as a depeg — and \
             `settle` would latch `paused = true` on it until an admin cleared it"
        );

        // The skew bound is what stops that pair ever reaching `is_depegged`.
        let jitosol_ts = 1_787_361_652i64;
        assert!(!skew_within_bound(jitosol_ts, jitosol_ts + 1_920));
    }

    /// The measured cadence of the two sponsored accounts, as a bound on the
    /// constants rather than a comment. SOL refreshes inside the tight window;
    /// jitoSOL does not, which is why valuation gets its own looser bound.
    #[test]
    fn the_constants_match_the_measured_feed_cadence() {
        const SOL_OBSERVED_MAX_AGE: i64 = 67; // worst sample over 35 minutes
        const JITOSOL_OBSERVED_MAX_AGE: i64 = 2_083; // still climbing when sampling ended
        assert!(SOL_OBSERVED_MAX_AGE < MAX_ORACLE_AGE_DEPEG);
        assert!(JITOSOL_OBSERVED_MAX_AGE > MAX_ORACLE_AGE_DEPEG);
        assert!(JITOSOL_OBSERVED_MAX_AGE < MAX_ORACLE_AGE_VALUATION);
    }
}

#[cfg(test)]
mod pyth_layout_tests {
    use super::*;

    /// The real mainnet sponsored SOL/USD account, byte for byte, read
    /// 2026-08-21. 134 bytes, owner `rec5EKMGg6…`, `$93.63 ±5.1bps`.
    const SOL_ACCOUNT_HEX: &str = concat!(
        "22f123639d7ef4cd60314704340deddf371fd42472148f248e9d1a6d1a5eb2ac",
        "3acd8b7fd5d6b24301ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7",
        "bc0f4cfac8c280b56d18aab02d0200000007ca3a0000000000f8ffffff650089",
        "6a000000006500896a000000006826862f02000000767b400000000000db5746",
        "1a0000000000",
    );

    /// The real mainnet sponsored jitoSOL/USD account, same read.
    const JITOSOL_ACCOUNT_HEX: &str = concat!(
        "22f123639d7ef4cd93f6880418b35aad10f98e24e374d087058430512df03245",
        "e0ada7647385b53b0167be9f519b95cf24338801051f9a808eff0a578ccb388d",
        "b73b7f6fe1de019ffb3a3157d602000000de7bf30200000000f8ffffff74f988",
        "6a0000000074f9886a0000000090b2f5d302000000bea0ac0100000000f14446",
        "1a0000000000",
    );

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    /// A sponsored account is 134 bytes but only 133 are meaningful: Anchor
    /// sizes `verification_level` at its 2-byte maximum (`Partial{u8}`), and
    /// every real account is `Full`, which borsh writes as a single byte. One
    /// unused byte is left at the tail.
    #[test]
    fn the_real_account_carries_one_trailing_byte() {
        for hex in [SOL_ACCOUNT_HEX, JITOSOL_ACCOUNT_HEX] {
            let data = unhex(hex);
            assert_eq!(data.len(), 134);
            // 8 discriminator + 32 write_authority + 1 Full + 84 message + 8 slot
            assert_eq!(8 + 32 + 1 + 84 + 8, 133);
            assert_eq!(data[40], 1, "verification_level should be Full (1 byte)");
            assert_eq!(*data.last().unwrap(), 0, "the tail byte is unused padding");
        }
    }

    /// borsh 0.10's `try_from_slice` rejects any input it does not consume
    /// completely. Against a real account that trailing byte is fatal.
    #[test]
    fn try_from_slice_rejects_the_real_account() {
        let data = unhex(SOL_ACCOUNT_HEX);
        assert!(
            PriceUpdateV2::try_from_slice(&data[8..]).is_err(),
            "if this ever passes, borsh stopped requiring full consumption and \
             the reader can go back to try_from_slice"
        );
    }

    /// `deserialize` reads the struct and leaves the remainder alone, which is
    /// what a reader of a fixed-size Anchor account wants.
    #[test]
    fn deserialize_accepts_the_real_account() {
        for (hex, feed, want_price, want_exp) in [
            (SOL_ACCOUNT_HEX, SOL_USD_FEED_ID, 9_356_487_192i64, -8i32),
            (JITOSOL_ACCOUNT_HEX, JITOSOL_USD_FEED_ID, 12_185_973_050i64, -8i32),
        ] {
            let data = unhex(hex);
            let mut cursor = &data[8..];
            let update = PriceUpdateV2::deserialize(&mut cursor).expect("real account must parse");
            assert_eq!(update.price_message.feed_id, feed);
            assert_eq!(update.price_message.price, want_price);
            assert_eq!(update.price_message.exponent, want_exp);
        }
    }
}
