//! Open normal-basis position on Phoenix (Ember).
//!
//! Sequence (USDC-margin design; jitoSOL is NEVER posted to Phoenix):
//! 1. Swap (usdc_amount − margin_usdc) of vault USDC → jitoSOL via Jupiter V6,
//!    held unlevered in the vault as the delta hedge.
//! 2. Ember `deposit` margin_usdc USDC → canonical collateral token.
//! 3. Phoenix `DepositFunds` the canonical token into the vault's trader margin.
//! 4. Phoenix `PlaceMarketOrder` Side::Ask (short), sized ON-CHAIN from the
//!    jitoSOL the swap actually delivered → delta-neutral against the spot leg.
//!
//! The keeper sizes margin_usdc (~9% of the deployed notional for ~10x) and
//! supplies the Jupiter swap data + the Phoenix "arena" accounts as
//! remaining_accounts. It does NOT set the short: the program computes it from
//! the vault's realized jitoSOL at the stake-pool rate, after the swap, so the
//! hedge matches what was received rather than what was quoted. The keeper's
//! `max_short_base_lots` is a ceiling on that order.
//!
//! From Idle this opens the position. In Normal it ADDS to it, the same three
//! legs at the same ratio, so a deposit made while hedged is deployed into the
//! trade rather than sitting in lending until the next park-and-reopen cycle.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{
    hedge_target_lots, hedge_within_tolerance, jitosol_to_sol_1e9, short_order_lots, PositionMode,
    Vault,
};
use crate::utils::{jupiter_swap, oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = !vault.paused @ KsusdError::Paused,
        constraint = vault.phoenix_initialized @ KsusdError::InvalidParams,
        constraint = matches!(vault.position_mode, PositionMode::Idle | PositionMode::Normal)
            @ KsusdError::PositionAlreadyOpen,
    )]
    pub vault: Box<Account<'info, Vault>>,

    // ─── Vault token accounts ────────────────────────────────────────────────
    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(mut, token::mint = vault.jitosol_mint, token::authority = vault)]
    pub vault_jitosol_account: Box<Account<'info, TokenAccount>>,

    /// Vault's canonical collateral-token ATA (Phoenix margin token).
    #[account(mut, address = vault.phoenix_canonical_ata @ KsusdError::InvalidParams)]
    pub vault_canonical_account: Box<Account<'info, TokenAccount>>,

    // ─── Phoenix / Ember accounts ────────────────────────────────────────────
    /// CHECK: Phoenix program.
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: Ember program.
    pub ember_program: UncheckedAccount<'info>,
    /// CHECK: Phoenix log authority.
    pub phoenix_log_authority: UncheckedAccount<'info>,
    /// CHECK: Phoenix global config — pinned via vault state.
    #[account(mut, address = vault.phoenix_global_config @ KsusdError::InvalidParams)]
    pub phoenix_global_config: UncheckedAccount<'info>,
    /// CHECK: the vault's Phoenix trader account — pinned via vault state.
    #[account(mut, address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: SOL-PERP orderbook (market) — pinned via vault state.
    #[account(mut, address = vault.phoenix_market @ KsusdError::InvalidParams)]
    pub phoenix_market: UncheckedAccount<'info>,
    /// CHECK: perp asset map — pinned to the one recorded at `enable_phoenix` (PHX2).
    #[account(mut, address = vault.phoenix_perp_asset_map @ KsusdError::InvalidParams)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: Phoenix global vault (per canonical mint) — PDA ["vault", mint].
    #[account(mut)]
    pub global_vault: UncheckedAccount<'info>,
    /// CHECK: spline collection — PDA ["spline", market].
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: Ember state PDA.
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: Ember vault PDA.
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: Ember canonical mint — pinned via vault state.
    #[account(mut, address = vault.canonical_mint @ KsusdError::InvalidParams)]
    pub canonical_mint: UncheckedAccount<'info>,
    /// CHECK: USDC mint — pinned via vault state.
    #[account(address = vault.usdc_mint @ KsusdError::InvalidParams)]
    pub usdc_mint: UncheckedAccount<'info>,

    /// CHECK: Jupiter V6 program — validated by CPI helper.
    pub jupiter_program: UncheckedAccount<'info>,

    /// CHECK: Pyth SOL/USD oracle — pinned via vault state.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth jitoSOL/USD oracle — depeg guard.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,
    /// CHECK: Jito stake pool — pinned via vault state, address re-checked on read.
    #[account(address = vault.jito_stake_pool @ KsusdError::InvalidParams)]
    pub jito_stake_pool: UncheckedAccount<'info>,


    /// Keeper-gated.
    pub keeper: Signer<'info>,
    pub token_program: Program<'info, Token>,
    // remaining_accounts:
    //   [0..jupiter_account_count]              Jupiter V6 swap accounts
    //   [jupiter..jupiter+arena_account_count]  Phoenix arena slices
    //                                           (global_trader_index[] + active_trader_buffer[])
}

#[allow(clippy::too_many_arguments)]
pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, OpenPosition<'info>>,
    usdc_amount: u64,
    margin_usdc: u64,
    max_short_base_lots: u64,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    min_jitosol_out: u64,
    jupiter_swap_data: Vec<u8>,
    jupiter_account_count: u8,
    arena_account_count: u8,
) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(usdc_amount > 0, KsusdError::ZeroDeposit);
    require!(max_short_base_lots > 0, KsusdError::InvalidParams);
    // Absolute single-venue concentration cap (0 = disabled), on the total
    // short after this order — an add must not walk the position past it. The
    // order is never larger than this ceiling, so checking the ceiling covers it.
    require!(
        ctx.accounts.vault.short_within_size_cap(max_short_base_lots),
        KsusdError::PerpShortExceedsSizeCap
    );
    let adding = ctx.accounts.vault.position_mode == PositionMode::Normal;
    require!(margin_usdc <= usdc_amount, KsusdError::InvalidParams);

    // Leverage floor. `max_position_base_lots` above caps absolute SIZE, but
    // nothing otherwise ties `margin_usdc` to the position it backs — a buggy
    // or compromised keeper could post token margin against a full-size short
    // and sit one wick away from liquidation. Since the short is sized
    // delta-neutral against the `usdc_amount - margin_usdc` spot leg, notional
    // tracks deployed capital, so this ratio bounds effective leverage at
    // `(10_000 - min_margin_bps) / min_margin_bps`.
    let min_margin_bps = ctx.accounts.vault.min_margin_bps;
    if min_margin_bps > 0 {
        let required = (usdc_amount as u128)
            .checked_mul(min_margin_bps as u128)
            .ok_or(KsusdError::MathOverflow)?
            .div_ceil(10_000); // round up — never under-margin by a rounding unit
        require!(
            (margin_usdc as u128) >= required,
            KsusdError::MarginBelowMinimum
        );
    }

    require!(ctx.accounts.vault.oracles_initialized, KsusdError::InvalidParams);

    // jitoSOL depeg guard before committing.
    oracle::require_no_jitosol_depeg(
        &ctx.accounts.jitosol_oracle.to_account_info(),
        &ctx.accounts.sol_oracle.to_account_info(),
        &ctx.accounts.jito_stake_pool.to_account_info(),
        ctx.accounts.vault.lst_depeg_bps,
    )?;

    // Min dwell + funding-EMA gates. Dwell guards against churning between
    // modes; an add changes no mode, so only an open from Idle waits on it.
    // The funding gates apply to both: adding is a fresh bet on the same signal.
    let now = Clock::get()?.unix_timestamp;
    if !adding {
        let dwell = now.saturating_sub(ctx.accounts.vault.last_mode_change_ts);
        require!(
            dwell >= ctx.accounts.vault.min_dwell_seconds as i64,
            KsusdError::MinDwellNotElapsed
        );
    }
    require!(
        ctx.accounts.vault.funding_smooth_last_ts > 0,
        KsusdError::FundingThresholdNotMet
    );
    let ema_age = now.saturating_sub(ctx.accounts.vault.funding_smooth_last_ts);
    require!(
        ema_age <= ctx.accounts.vault.funding_max_staleness_seconds as i64,
        KsusdError::FundingSignalStale
    );
    require!(
        ctx.accounts.vault.funding_apr_smoothed_bps
            >= ctx.accounts.vault.funding_threshold_normal_bps,
        KsusdError::FundingThresholdNotMet
    );

    // Buffer guard: can't spend below either buffer rule. Counts lent USDC
    // toward the total buffer, so lending the non-instant tranche doesn't
    // starve deployment. Identical to the old `idle - liquidity_buffer_target()`
    // whenever nothing is lent.
    let idle = ctx.accounts.vault_usdc_account.amount;
    let max_spendable = ctx.accounts.vault.spendable_idle_usdc(idle);
    require!(usdc_amount <= max_spendable, KsusdError::LendingBreachesBuffer);

    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];
    // Jupiter requires the swap's user authority to sign, and that is this
    // vault PDA. Passed to route_swap so it can mark the vault's own meta as a
    // signer for invoke_signed — it cannot be one on the outer transaction.
    let vault_key = ctx.accounts.vault.key();

    // Pin the ancillary Phoenix/Ember custody accounts before any CPI (F7).
    phoenix_cpi::require_pinned_ancillary(
        &ctx.accounts.ember_state.key(),
        &ctx.accounts.ember_vault.key(),
        &ctx.accounts.global_vault.key(),
        &ctx.accounts.spline_collection.key(),
        &ctx.accounts.phoenix_log_authority.key(),
        &ctx.accounts.vault.canonical_mint,
        &ctx.accounts.vault.phoenix_market,
    )?;

    // Split remaining_accounts into Jupiter + arena groups.
    let jup_n = jupiter_account_count as usize;
    let arena_n = arena_account_count as usize;
    let off1 = jup_n.checked_add(arena_n).ok_or(KsusdError::InvalidParams)?;
    require!(ctx.remaining_accounts.len() >= off1, KsusdError::InvalidParams);
    let jupiter_accs = &ctx.remaining_accounts[..jup_n];
    let arena_accs = &ctx.remaining_accounts[jup_n..off1];

    // 1. Swap the spot-leg portion USDC → jitoSOL.
    let swap_usdc = usdc_amount.saturating_sub(margin_usdc);
    let jitosol_before = ctx.accounts.vault_jitosol_account.amount;
    // A spot-leg budget with no route used to skip the swap silently, leaving
    // the short below with nothing behind it.
    require!(
        swap_usdc == 0 || !jupiter_swap_data.is_empty(),
        KsusdError::JupiterSwapFailed
    );
    if swap_usdc > 0 {
        // Oracle-derived floor on jitoSOL received — defense-in-depth so a
        // compromised keeper can't drain via a lax `min_jitosol_out`. We take
        // the stricter of the keeper's min and the oracle floor.
        // At the TIGHT bound: this price sets an execution floor against a swap
        // landing in this same transaction, and the slippage budget cannot also
        // absorb an old mark's drift from the live quote. See
        // `read_jitosol_usd_1e8_for_execution`.
        let jit_usd_1e8 = oracle::read_jitosol_usd_1e8_for_execution(
            &ctx.accounts.jitosol_oracle.to_account_info(),
        )?;
        // usdc_6 → jitosol_9 at price: jitosol_9 = usdc_6 * 1e11 / price_1e8
        let expected_jitosol = (swap_usdc as u128)
            .checked_mul(100_000_000_000u128)
            .ok_or(KsusdError::MathOverflow)?
            .checked_div((jit_usd_1e8 as u128).max(1))
            .ok_or(KsusdError::MathOverflow)?;
        let slippage_bps = ctx.accounts.vault.max_swap_slippage_bps as u128;
        let oracle_floor = expected_jitosol
            .checked_mul(10_000u128.saturating_sub(slippage_bps))
            .ok_or(KsusdError::MathOverflow)?
            .checked_div(10_000u128)
            .ok_or(KsusdError::MathOverflow)?
            .min(u64::MAX as u128) as u64;
        let min_out = min_jitosol_out.max(oracle_floor);

        // Bound the source-side spend (F8): `require_min_received` only checks
        // the destination rose by ≥ floor; nothing stops a keeper-supplied route
        // from spending more USDC than the intended `swap_usdc`. Snapshot the
        // USDC ATA and assert we spent at most `swap_usdc`, so the swap can't
        // over-convert the buffer / break delta-neutrality.
        let usdc_before_swap = ctx.accounts.vault_usdc_account.amount;
        jupiter_swap::route_swap(
            &ctx.accounts.jupiter_program.to_account_info(),
            jupiter_swap_data,
            jupiter_accs,
            &vault_key,
            signer_seeds,
        )?;
        ctx.accounts.vault_usdc_account.reload()?;
        let usdc_spent = usdc_before_swap.saturating_sub(ctx.accounts.vault_usdc_account.amount);
        require!(usdc_spent <= swap_usdc, KsusdError::SlippageExceeded);
        ctx.accounts.vault_jitosol_account.reload()?;
        let jitosol_after = ctx.accounts.vault_jitosol_account.amount;
        jupiter_swap::require_min_received(jitosol_before, jitosol_after, min_out)?;
    }

    // 2. Ember deposit margin_usdc (USDC → canonical) into the vault's canonical ATA.
    if margin_usdc > 0 {
        phoenix_cpi::ember_deposit(
            &ctx.accounts.ember_program.to_account_info(),
            &ctx.accounts.vault.to_account_info(),
            &ctx.accounts.ember_state.to_account_info(),
            &ctx.accounts.usdc_mint.to_account_info(),
            &ctx.accounts.canonical_mint.to_account_info(),
            &ctx.accounts.vault_usdc_account.to_account_info(),
            &ctx.accounts.vault_canonical_account.to_account_info(),
            &ctx.accounts.ember_vault.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            margin_usdc,
            signer_seeds,
        )?;

        // 3. Phoenix DepositFunds: canonical → trader margin account.
        phoenix_cpi::phoenix_deposit(
            &ctx.accounts.phoenix_program.to_account_info(),
            &ctx.accounts.phoenix_log_authority.to_account_info(),
            &ctx.accounts.phoenix_global_config.to_account_info(),
            &ctx.accounts.vault.to_account_info(),
            &ctx.accounts.vault_canonical_account.to_account_info(),
            &ctx.accounts.phoenix_trader.to_account_info(),
            &ctx.accounts.global_vault.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            arena_accs,
            margin_usdc,
            signer_seeds,
        )?;
    }

    // Snapshot the trader's existing position for this asset BEFORE the order.
    // Measuring the delta rather than the ending balance matters: if a previous
    // cycle's `close_position` left residue, an ending-balance check would read
    // that residue as this order's fill and pass while nothing actually filled.
    let (base_lots_before, quote_entry_before) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_position(
            &trader_data,
            ctx.accounts.vault.phoenix_perp_asset_id,
        )
    };

    // Size the short from what the swap DELIVERED. The vault's whole jitoSOL
    // balance, at the stake-pool rate, sets the total short it needs; the order
    // is that total less what the venue already holds — the whole target when
    // opening, the difference when adding. Comparing totals is also the basis
    // `rebalance_hedge` targets.
    ctx.accounts.vault_jitosol_account.reload()?;
    let rr_1e9 = oracle::read_jitosol_sol_rr_1e9(&ctx.accounts.jito_stake_pool.to_account_info())?;
    let target_lots = hedge_target_lots(
        jitosol_to_sol_1e9(ctx.accounts.vault_jitosol_account.amount, rr_1e9),
        ctx.accounts.vault.perp_base_lot_lamports,
    );
    let order_lots = short_order_lots(target_lots, base_lots_before, max_short_base_lots)
        .ok_or(KsusdError::HedgeSizeMismatch)?;

    // 4. Place the market SHORT (Side::Ask) on SOL-PERP.
    let client_order_id = ctx.accounts.vault.next_client_order_id();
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
        phoenix_cpi::Side::Ask,
        order_lots,
        min_base_lots_to_fill,
        min_quote_lots_to_fill,
        client_order_id,
        false,       // reduce_only
        signer_seeds,
    )?;

    // 5. Read back the REALIZED short before recording anything (finding F10).
    //
    // `place_market_order` is an IOC against a book the capacity work measures
    // in the hundreds of thousands of dollars. A thin book fills part of the
    // order and returns Ok. Recording the REQUESTED size would then leave the
    // vault believing it is hedged when it is only partly hedged — a silent
    // naked long on the jitoSOL leg we just bought in full, in the one mode
    // that carries price risk. It also corrupts the exit: `close_position` and
    // `emergency_close` both size their reduce-only order off
    // `position_base_amount`, so an overstated figure means the unwind asks for
    // lots that were never opened.
    //
    // `min_base_lots_to_fill` is the keeper's own floor and Phoenix enforces it,
    // but it is keeper-supplied and can legitimately be 0. This is the on-chain
    // backstop that does not depend on the keeper getting that argument right.
    let (base_lots_after, quote_entry_after) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_position(
            &trader_data,
            ctx.accounts.vault.phoenix_perp_asset_id,
        )
    };

    // And what it filled AT. `min_quote_lots_to_fill` above is keeper-supplied
    // and may legitimately be 0, so this is the program's own price bound —
    // the Phoenix successor to the Drift-era fill-price assertion (PHX1).
    phoenix_cpi::assert_fill_price_within(
        base_lots_before,
        quote_entry_before,
        base_lots_after,
        quote_entry_after,
        ctx.accounts.vault.perp_base_lot_lamports,
        oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?,
        ctx.accounts.vault.max_swap_slippage_bps,
    )?;

    // A short moves the signed position DOWN, so the delta is negative and its
    // magnitude is what actually filled. All-or-nothing: a partial fill reverts
    // the whole transaction, which unwinds the jitoSOL swap and the posted
    // margin with it. Better to open nothing than to open a half-hedge and
    // record it as whole.
    let filled_short_lots = (base_lots_before as i128)
        .checked_sub(base_lots_after as i128)
        .ok_or(KsusdError::MathOverflow)?;
    require!(
        filled_short_lots >= order_lots as i128,
        KsusdError::PerpFillIncomplete
    );

    // The short must hedge the spot leg the vault actually holds. The order was
    // sized to `target_lots`, but the keeper's ceiling can clip it below that,
    // so the venue's resulting TOTAL is still held to the target. This is what
    // stops a clipped order — or a venue that books the fill differently —
    // from leaving a partial hedge recorded as whole.
    require!(base_lots_after <= 0, KsusdError::HedgeSizeMismatch);
    require!(
        hedge_within_tolerance(
            base_lots_after.unsigned_abs(),
            target_lots,
            ctx.accounts.vault.max_swap_slippage_bps,
        ),
        KsusdError::HedgeSizeMismatch
    );

    // 6. Update vault state from the realized fill, never the request. The
    // base amount is the true total on the venue, which `close_position` /
    // `emergency_close` size their reduce-only order off.
    let vault = &mut ctx.accounts.vault;
    vault.record_open(base_lots_after, margin_usdc, now)?;

    msg!(
        "open_position({}): swap {} USDC->jitoSOL, {} USDC margin, short {} base lots",
        if adding { "add" } else { "open" },
        swap_usdc,
        margin_usdc,
        order_lots
    );
    emit!(PositionOpened {
        mode: PositionMode::Normal,
        usdc_amount,
        margin_usdc,
        base_amount: vault.position_base_amount,
        added: adding,
        timestamp: now,
    });
    Ok(())
}

#[event]
pub struct PositionOpened {
    pub mode: PositionMode,
    pub usdc_amount: u64,
    pub margin_usdc: u64,
    pub base_amount: i64,
    /// True when this added to an open position rather than opening one.
    pub added: bool,
    pub timestamp: i64,
}
