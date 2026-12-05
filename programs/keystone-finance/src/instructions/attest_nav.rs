//! Keeper-attested NAV update for the position-side components that `settle`
//! can't compute on-chain in a single CU budget (jitoSOL × oracle +
//! settled_pnl + Kamino obligation values).
//!
//! Idle-mode vaults don't need this — `settle` fully refreshes NAV. This ix
//! only matters when `position_mode != Idle`.
//!
//! Safeguards:
//!   1. Keeper-gated via `vault.authorized_keeper`.
//!   2. Per-hour relative-change cap via `max_nav_change_bps_per_hour`.
//!   3. Oracle-derived absolute sanity bound — even a compromised keeper can't
//!      attest a NAV more than `sanity_band_bps` away from the oracle-implied
//!      ceiling (idle_usdc + lent + jitoSOL_value + 2× collateral).
//!      Cheap defense against keeper key compromise.

use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

use crate::errors::KsusdError;
use crate::state::{
    delta_bps, hedge_target_lots, jitosol_to_sol_1e9, lots_to_usdc, perp_equity_usdc,
    PositionMode, Vault,
};
use crate::utils::{oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct AttestNav<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    // ─── NAV inputs (read-only) for the oracle sanity bound ───────────────────
    #[account(
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(
        token::mint = vault.jitosol_mint,
        token::authority = vault,
    )]
    pub vault_jitosol_account: Box<Account<'info, TokenAccount>>,

    /// CHECK: Pyth SOL/USD account (validated against vault + feed-ID).
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,

    /// CHECK: Pyth jitoSOL/USD account.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,

    // ─── The perp leg, read directly ─────────────────────────────────────────
    // These turn the sanity band from a +/-50% guess into an actual check. The
    // keeper used to be trusted for the entire position-side value; now the
    // program reads it off the venue and only accepts a NAV that agrees.
    /// CHECK: the vault's Phoenix trader — pinned via vault state.
    #[account(address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: Jito stake pool — the redemption rate the hedge target is measured against.
    #[account(address = vault.jito_stake_pool @ KsusdError::InvalidParams)]
    pub jito_stake_pool: UncheckedAccount<'info>,

    pub keeper: Signer<'info>,
}

/// Absolute sanity band: keeper-posted NAV must be within this many bps of
/// the oracle-implied ceiling. Generous on purpose — only catches grossly
/// wrong attestations, not normal pricing drift.
const NAV_ATTEST_SANITY_BAND_BPS: u128 = 5_000; // ±50%

/// How far a posted NAV may sit from the program's own measurement of it.
///
/// 2%. Far tighter than the ±50% band above, and it can be, because that band
/// compares against a MODEL of the position (`usdc_margin_posted × 2`) while
/// this compares against the position itself. The slack that remains covers the
/// one thing the on-chain computation genuinely cannot see: Kamino interest
/// accrued past the recorded cost basis, which `harvest` folds in later.
const NAV_ATTEST_MEASURED_BAND_BPS: u128 = 200;

pub fn handler(ctx: Context<AttestNav>, new_nav_usdc: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(vault.oracles_initialized, KsusdError::InvalidParams);

    let now = Clock::get()?.unix_timestamp;
    let prev_nav = vault.cached_nav_usdc;

    // 1. Per-hour relative cap. Skip only on bootstrap (prev == 0).
    let elapsed = now.saturating_sub(vault.last_nav_attest_ts);
    if prev_nav > 0 {
        if elapsed == 0 {
            // Same-slot re-attestation: no time has passed, so the per-hour
            // cap would be zero. Rather than skip the cap (which would let a
            // keeper bounce NAV uncapped within one slot to game share price
            // around a deposit/withdraw — audit pass-2 finding), forbid any
            // change. To move NAV the keeper must wait for the next slot.
            require!(new_nav_usdc == prev_nav, KsusdError::NavChangeExceedsCap);
        } else {
            let max_bps_window = (vault.max_nav_change_bps_per_hour as u128)
                .saturating_mul(elapsed as u128)
                / 3_600;
            let max_delta = (prev_nav as u128)
                .saturating_mul(max_bps_window)
                / 10_000;
            let abs_delta = if new_nav_usdc >= prev_nav {
                (new_nav_usdc - prev_nav) as u128
            } else {
                (prev_nav - new_nav_usdc) as u128
            };
            require!(abs_delta <= max_delta, KsusdError::NavChangeExceedsCap);
        }
    }

    // 2. Oracle-derived absolute sanity bound (P1). Compute an upper bound on
    // plausible NAV from on-chain readable balances + jitoSOL × oracle. The
    // keeper's posted NAV must be within ±NAV_ATTEST_SANITY_BAND_BPS of it.
    //
    // Components included:
    //   - vault idle USDC
    //   - lent cost basis
    //   - jitoSOL in vault ATA × oracle (the unlevered spot leg)
    //   - usdc_margin_posted × 2  (USDC posted as Phoenix margin, with headroom
    //     for accrued funding PnL on the perp leg)
    //
    // Anything wildly above this is rejected.
    let jit_usd_1e8 = oracle::read_jitosol_usd_1e8(&ctx.accounts.jitosol_oracle.to_account_info())?;

    let idle = ctx.accounts.vault_usdc_account.amount as u128;
    let lent = vault.usdc_lent_kamino as u128;
    let jitosol_bal_native = ctx.accounts.vault_jitosol_account.amount as u128; // 1e9
    // jitoSOL value in USDC (1e6): native × usd_1e8 / 1e11 (native/1e9 × usd/1e8 × 1e6)
    let jitosol_usdc = jitosol_bal_native.saturating_mul(jit_usd_1e8 as u128) / 100_000_000_000u128;
    // Phoenix margin envelope: posted USDC + headroom for accrued funding PnL.
    let margin_envelope = (vault.usdc_margin_posted as u128).saturating_mul(2);

    let oracle_ceiling = idle
        .saturating_add(lent)
        .saturating_add(jitosol_usdc)
        .saturating_add(margin_envelope);

    let band = oracle_ceiling.saturating_mul(NAV_ATTEST_SANITY_BAND_BPS) / 10_000;
    let upper = oracle_ceiling.saturating_add(band);
    require!(
        (new_nav_usdc as u128) <= upper,
        KsusdError::NavChangeExceedsCap
    );

    // 2b. Symmetric lower bound. The idle USDC, lent basis, and jitoSOL
    // spot leg are all provably present on-chain right now, so NAV cannot
    // legitimately sit far below them. Exclude the Phoenix margin from the floor
    // (a stressed perp leg can lose it) and allow the same band of slack. Without
    // a floor, a compromised keeper could grind NAV down within the per-hour cap
    // to depress the share price, deposit cheap, then restore it (P1 follow-up).
    let oracle_floor_components = idle
        .saturating_add(lent)
        .saturating_add(jitosol_usdc);
    let floor_band = oracle_floor_components
        .saturating_mul(NAV_ATTEST_SANITY_BAND_BPS)
        .checked_div(10_000)
        .ok_or(KsusdError::MathOverflow)?;
    let lower = oracle_floor_components.saturating_sub(floor_band);
    require!(
        (new_nav_usdc as u128) >= lower,
        KsusdError::NavChangeExceedsCap
    );

    // 2c. The perp leg, read off the venue rather than taken on trust.
    //
    // The band above is a ±50% guess because it models the position as
    // `usdc_margin_posted × 2` — the program could not see the real thing. It
    // can now: the trader account carries settled collateral and the position's
    // quote balance, and the SOL oracle prices the position. That turns a guess
    // into a measurement.
    //
    // `deposit` and `withdraw_instant` already mark the leg themselves, so this
    // is the last path where the keeper's number stood unchecked.
    let mut observed_delta_bps = 0u64;
    if matches!(vault.position_mode, PositionMode::Normal) {
        let sol_px = oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?;
        let (base_lots, quote_entry, collateral) = {
            let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
            let (l, q) = phoenix_cpi::read_trader_position(&trader_data, vault.phoenix_perp_asset_id);
            (l, q, phoenix_cpi::read_trader_quote_collateral(&trader_data))
        };
        let equity = perp_equity_usdc(
            collateral,
            quote_entry,
            base_lots,
            vault.perp_base_lot_lamports,
            sol_px,
        );

        // What the program itself computes NAV to be, using only chain state.
        let measured = (idle as i128)
            .saturating_add(lent as i128)
            .saturating_add(jitosol_usdc as i128)
            .saturating_add(equity);
        let measured_floor = measured.max(0) as u128;

        // The keeper may still differ — it can see Kamino interest accrued past
        // the recorded cost basis, which this computation cannot. But it may not
        // differ by MUCH. A tight band here is worth far more than the ±50% one
        // above, because it is measured against the real position.
        let tolerance = measured_floor.saturating_mul(NAV_ATTEST_MEASURED_BAND_BPS) / 10_000;
        let posted = new_nav_usdc as u128;
        let gap = posted.abs_diff(measured_floor);
        require!(gap <= tolerance, KsusdError::NavDisagreesWithVenue);

        // Delta, for the event. Same functions `rebalance_hedge` uses, so the
        // number reported here can never disagree with the one acted on.
        if vault.perp_base_lot_lamports > 0 {
            let rr = oracle::read_jitosol_sol_rr_1e9(&ctx.accounts.jito_stake_pool.to_account_info())
                .unwrap_or(0);
            if rr > 0 {
                let target = hedge_target_lots(
                    jitosol_to_sol_1e9(ctx.accounts.vault_jitosol_account.amount, rr),
                    vault.perp_base_lot_lamports,
                );
                let current = base_lots.unsigned_abs();
                let gap_lots = target.abs_diff(current);
                observed_delta_bps = delta_bps(
                    lots_to_usdc(gap_lots, vault.perp_base_lot_lamports, sol_px),
                    vault.effective_nav_usdc(),
                );
                emit!(DeltaObserved {
                    target_base_lots: target,
                    current_base_lots: base_lots,
                    delta_bps: observed_delta_bps,
                    band_bps: vault.delta_band_bps,
                    breaches_band: vault.delta_band_bps > 0
                        && observed_delta_bps >= vault.delta_band_bps as u64,
                    perp_equity_usdc: equity,
                    timestamp: now,
                });
            }
        }
    }

    // 3. Commit.
    vault.cached_nav_usdc = new_nav_usdc;
    vault.last_nav_attest_ts = now;

    // Crystallize perf fees on the new price before recomputing the share price /
    // peak, so the HWM stays caught up between deposits (audit finding F3).
    vault.accrue_perf_fees(Clock::get()?.unix_timestamp);

    let price = vault.share_price_1e9();
    if price > vault.peak_share_price_1e9 {
        vault.peak_share_price_1e9 = price;
    }

    msg!(
        "attest_nav: prev={}, new={}, oracle_ceiling={}, share_price_1e9={}",
        prev_nav, new_nav_usdc, oracle_ceiling, price
    );
    emit!(NavAttested {
        prev_nav_usdc: prev_nav,
        new_nav_usdc,
        oracle_ceiling_usdc: oracle_ceiling.min(u64::MAX as u128) as u64,
        share_price_1e9: price,
        keeper: ctx.accounts.keeper.key(),
        timestamp: now,
    });
    Ok(())
}

#[event]
pub struct NavAttested {
    pub prev_nav_usdc: u64,
    pub new_nav_usdc: u64,
    pub oracle_ceiling_usdc: u64,
    pub share_price_1e9: u64,
    pub keeper: Pubkey,
    pub timestamp: i64,
}

/// Emitted on every attestation while a position is open — the "delta on
/// accrual" signal. Between rebalances this is the only thing reporting how far
/// the book has drifted, and it uses the same maths `rebalance_hedge` acts on.
#[event]
pub struct DeltaObserved {
    pub target_base_lots: u64,
    pub current_base_lots: i64,
    pub delta_bps: u64,
    pub band_bps: u16,
    /// True when a rebalance would fire on this reading.
    pub breaches_band: bool,
    pub perp_equity_usdc: i128,
    pub timestamp: i64,
}
