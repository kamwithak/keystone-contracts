//! Resize the perp short so it matches the jitoSOL leg in SOL units.
//!
//! WHY THIS EXISTS. The book is sized delta-neutral when the position opens and
//! then drifts, because jitoSOL appreciates against SOL at the staking rate —
//! ~6.5%/yr, so ~1.6 bps/day. Left alone, that accrual is unhedged SOL exposure.
//! Which is to say: the yield is earned in SOL and its dollar value floats.
//! Selling it forward is what turns staking yield into DOLLAR yield, so this is
//! not merely risk hygiene — it is the mechanism the product's headline
//! describes. It is also what the docs already promise ("rebalances on a
//! schedule", "until the keeper resizes it") and, until now, nothing delivered.
//!
//! THE KEEPER SUPPLIES NO SIZE. That is the point. The handler reads the spot
//! leg, the redemption rate and the venue's own position, computes the target
//! itself, and trades the difference. The keeper chooses only *when* to call and
//! what fill floors to accept. A compromised keeper cannot steer the hedge;
//! the worst it can do is call at a bad moment, bounded by the clip.
//!
//! Three bounds, each closing a different failure:
//!   - `delta_band_bps` — below it there is nothing to correct, and trading
//!     anyway would churn fees against noise.
//!   - `max_rebalance_clip_lots` — market impact. A correction after a long
//!     quiet period walks in over several calls rather than one thin sweep.
//!   - `max_position_base_lots` — checked against the RESULTING TOTAL, not the
//!     increment, or a keeper steps past the cap in slices.
//!
//! Deliberately NOT touched: `last_mode_change_ts`. A resize is not a mode flip,
//! so it must not restart the dwell clock that governs Normal↔Idle transitions.

use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

use crate::errors::KsusdError;
use crate::state::{
    delta_bps, hedge_target_lots, jitosol_to_sol_1e9, lots_to_usdc, max_lots_for_collateral,
    PositionMode, Vault,
};
use crate::utils::{oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct RebalanceHedge<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = !vault.paused @ KsusdError::Paused,
        constraint = vault.phoenix_initialized @ KsusdError::InvalidParams,
        constraint = vault.position_mode == PositionMode::Normal @ KsusdError::PositionNotOpen,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// The spot leg. Read-only — a resize moves the perp, never the spot.
    #[account(token::mint = vault.jitosol_mint, token::authority = vault)]
    pub vault_jitosol_account: Box<Account<'info, TokenAccount>>,

    // ─── Phoenix ─────────────────────────────────────────────────────────────
    /// CHECK: Phoenix program.
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: Phoenix log authority.
    pub phoenix_log_authority: UncheckedAccount<'info>,
    /// CHECK: Phoenix global config — pinned via vault state.
    #[account(mut, address = vault.phoenix_global_config @ KsusdError::InvalidParams)]
    pub phoenix_global_config: UncheckedAccount<'info>,
    /// CHECK: the vault's Phoenix trader account — pinned via vault state.
    #[account(mut, address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: SOL-PERP orderbook — pinned via vault state.
    #[account(mut, address = vault.phoenix_market @ KsusdError::InvalidParams)]
    pub phoenix_market: UncheckedAccount<'info>,
    /// CHECK: perp asset map — pinned to the one recorded at `enable_phoenix` (PHX2).
    #[account(mut, address = vault.phoenix_perp_asset_map @ KsusdError::InvalidParams)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: spline collection — PDA ["spline", market].
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,

    // ─── Oracles ─────────────────────────────────────────────────────────────
    /// CHECK: Pyth SOL/USD — values the delta. Pinned via vault state.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth jitoSOL/USD — depeg guard. Pinned via vault state.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,
    /// CHECK: Jito stake pool — the redemption rate the target is computed from.
    #[account(address = vault.jito_stake_pool @ KsusdError::InvalidParams)]
    pub jito_stake_pool: UncheckedAccount<'info>,

    /// Keeper-gated. Unlike `emergency_close` this moves the hedge rather than
    /// removing it, so it is not a path we want open to anyone.
    pub keeper: Signer<'info>,
    // remaining_accounts: [0..arena_account_count] Phoenix arenas.
}

pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, RebalanceHedge<'info>>,
    arena_account_count: u8,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(ctx.accounts.vault.oracles_initialized, KsusdError::InvalidParams);

    let band_bps = ctx.accounts.vault.delta_band_bps;
    let lot_size = ctx.accounts.vault.perp_base_lot_lamports;
    require!(band_bps > 0 && lot_size > 0, KsusdError::RebalanceDisabled);

    // A depeg makes the redemption rate an unsafe basis for the target: the
    // whole computation assumes jitoSOL converts to SOL at that rate, which is
    // exactly what a depeg falsifies. Refuse rather than re-hedge into it.
    oracle::require_no_jitosol_depeg(
        &ctx.accounts.jitosol_oracle.to_account_info(),
        &ctx.accounts.sol_oracle.to_account_info(),
        &ctx.accounts.jito_stake_pool.to_account_info(),
        ctx.accounts.vault.lst_depeg_bps,
    )?;

    // ── 1. What the hedge SHOULD be ──────────────────────────────────────────
    let rr_1e9 = oracle::read_jitosol_sol_rr_1e9(&ctx.accounts.jito_stake_pool.to_account_info())?;
    let sol_1e9 = jitosol_to_sol_1e9(ctx.accounts.vault_jitosol_account.amount, rr_1e9);
    let target_lots = hedge_target_lots(sol_1e9, lot_size);

    // ── 2. What it actually IS, per the venue ────────────────────────────────
    // Read the trader account, not `vault.position_base_amount`. Cached state is
    // what we believe; the venue is what is true, and a partial fill on any
    // earlier close can separate the two.
    let (current_signed, quote_entry_before, collateral) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        let (lots, quote) =
            phoenix_cpi::read_trader_position(&trader_data, ctx.accounts.vault.phoenix_perp_asset_id);
        (lots, quote, phoenix_cpi::read_trader_quote_collateral(&trader_data))
    };
    // The hedge is a SHORT, so the venue reports it negative. A positive reading
    // means the book is long the perp too — not a state this instruction should
    // try to trade out of.
    require!(current_signed <= 0, KsusdError::RebalanceWrongDirection);
    let current_lots = current_signed.saturating_abs() as u64;

    // ── 3. Is the drift worth trading? ───────────────────────────────────────
    let (increase, gap_lots) = if target_lots >= current_lots {
        (true, target_lots - current_lots)
    } else {
        (false, current_lots - target_lots)
    };
    let sol_price_1e8 = oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?;
    let gap_usdc = lots_to_usdc(gap_lots, lot_size, sol_price_1e8);
    let observed_bps = delta_bps(gap_usdc, ctx.accounts.vault.effective_nav_usdc());
    require!(observed_bps >= band_bps as u64, KsusdError::DeltaWithinBand);

    // ── 4. Clip it ───────────────────────────────────────────────────────────
    let clip = ctx.accounts.vault.max_rebalance_clip_lots;
    let mut order_lots = if clip > 0 { gap_lots.min(clip) } else { gap_lots };
    require!(order_lots > 0, KsusdError::DeltaWithinBand);

    // Cap on the RESULTING total, never the increment — otherwise a keeper walks
    // past the ceiling one clip at a time.
    let mut collateral_capped = false;
    if increase {
        let resulting = current_lots.saturating_add(order_lots);
        let max_lots = ctx.accounts.vault.max_position_base_lots;
        require!(
            max_lots == 0 || resulting <= max_lots,
            KsusdError::PerpShortExceedsSizeCap
        );

        // COLLATERAL BOUND. The hedge target is a function of the spot leg, but
        // the short that can actually be CARRIED is a function of what is posted
        // at the venue. Those are different quantities and nothing tied them
        // together: growing the short raises the maintenance requirement while
        // collateral stays where it is, so a vault could rebalance itself into a
        // position its own margin could not support — correcting delta by
        // walking toward a liquidation.
        //
        // So the increase is clamped to what the posted collateral carries at
        // `min_margin_bps`. Clamped rather than rejected: a partial correction
        // still leaves the book closer to neutral, and refusing outright would
        // strand the drift with no recourse. The shortfall surfaces as residual
        // in the event, which is what tells an operator to add margin.
        let supported_lots = max_lots_for_collateral(
            collateral,
            ctx.accounts.vault.min_margin_bps,
            lot_size,
            sol_price_1e8,
        );
        if resulting > supported_lots {
            let room = supported_lots.saturating_sub(current_lots);
            require!(room > 0, KsusdError::MarginBelowMinimum);
            order_lots = room;
            collateral_capped = true;
            msg!(
                "rebalance_hedge: collateral supports {} lots, clamping the increase to {}",
                supported_lots, order_lots
            );
        }
    }

    // ── 5. Trade the difference ──────────────────────────────────────────────
    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];

    let arena_n = arena_account_count as usize;
    require!(ctx.remaining_accounts.len() >= arena_n, KsusdError::InvalidParams);
    let arena_accs = &ctx.remaining_accounts[..arena_n];

    phoenix_cpi::require_pinned_ancillary_market(
        &ctx.accounts.spline_collection.key(),
        &ctx.accounts.phoenix_log_authority.key(),
        &ctx.accounts.vault.phoenix_market,
    )?;

    let client_order_id = ctx.accounts.vault.next_client_order_id();
    // Under-hedged → sell more (Ask, not reduce-only). Over-hedged → buy back
    // (Bid, reduce-only). Reduce-only on the buy side caps the fill at the
    // outstanding position, so an overstated size cannot flip the book long.
    let (side, reduce_only) = if increase {
        (phoenix_cpi::Side::Ask, false)
    } else {
        (phoenix_cpi::Side::Bid, true)
    };
    phoenix_cpi::place_market_order(
        &ctx.accounts.phoenix_program.to_account_info(),
        &ctx.accounts.phoenix_log_authority.to_account_info(),
        &ctx.accounts.phoenix_global_config.to_account_info(),
        &ctx.accounts.vault.to_account_info(),
        &ctx.accounts.phoenix_trader.to_account_info(),
        &ctx.accounts.perp_asset_map.to_account_info(),
        arena_accs,
        &ctx.accounts.phoenix_market.to_account_info(),
        &ctx.accounts.spline_collection.to_account_info(),
        side,
        order_lots,
        min_base_lots_to_fill,
        min_quote_lots_to_fill,
        client_order_id,
        reduce_only,
        signer_seeds,
    )?;

    // ── 6. Record what actually happened ─────────────────────────────────────
    // Partial fills are ACCEPTED here, unlike `open_position` which reverts on
    // one. The difference is what a partial means: at open it is a half-hedge
    // recorded as whole, which is a lie. Here it is simply less correction than
    // asked for — the book is closer to neutral than it was, and the next call
    // finishes the job. Reverting would throw away a real improvement.
    let (after_signed, quote_entry_after) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_position(&trader_data, ctx.accounts.vault.phoenix_perp_asset_id)
    };

    // The program's own price bound on the fill (PHX1). The keeper's
    // `min_*_lots_to_fill` may legitimately be 0; this does not depend on it.
    phoenix_cpi::assert_fill_price_within(
        current_signed,
        quote_entry_before,
        after_signed,
        quote_entry_after,
        ctx.accounts.vault.perp_base_lot_lamports,
        sol_price_1e8,
        ctx.accounts.vault.max_swap_slippage_bps,
    )?;
    let filled = (current_signed as i128)
        .checked_sub(after_signed as i128)
        .ok_or(KsusdError::MathOverflow)?
        .unsigned_abs();

    let now = Clock::get()?.unix_timestamp;
    let residual_lots = if target_lots >= after_signed.saturating_abs() as u64 {
        target_lots - after_signed.saturating_abs() as u64
    } else {
        after_signed.saturating_abs() as u64 - target_lots
    };

    let vault = &mut ctx.accounts.vault;
    vault.position_base_amount = after_signed;
    vault.last_rebalance_ts = now;

    msg!(
        "rebalance_hedge: {} {} lots (asked {}), {} -> {} vs target {}",
        if increase { "sold" } else { "bought back" },
        filled,
        order_lots,
        current_lots,
        after_signed.saturating_abs(),
        target_lots
    );
    emit!(DeltaRebalanced {
        target_base_lots: target_lots,
        before_base_lots: current_signed,
        after_base_lots: after_signed,
        filled_lots: filled as u64,
        clipped: clip > 0 && gap_lots > clip,
        collateral_capped,
        observed_delta_bps: observed_bps,
        residual_lots,
        timestamp: now,
    });
    Ok(())
}

/// Emitted on every rebalance that trades. The residual is what the clip left
/// behind, so a monitor can tell "corrected" from "corrected as far as allowed".
#[event]
pub struct DeltaRebalanced {
    pub target_base_lots: u64,
    pub before_base_lots: i64,
    pub after_base_lots: i64,
    pub filled_lots: u64,
    pub clipped: bool,
    /// True when the increase was limited by posted collateral rather than by
    /// the clip — the signal that the position needs margin, not another call.
    pub collateral_capped: bool,
    pub observed_delta_bps: u64,
    pub residual_lots: u64,
    pub timestamp: i64,
}
