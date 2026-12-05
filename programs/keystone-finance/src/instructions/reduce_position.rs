//! De-lever the position proportionally: buy back part of the short, sell the
//! matching slice of the spot leg, and route the proceeds.
//!
//! ONE PRIMITIVE, TWO JOBS. The vault needs to shrink the position for two
//! unrelated reasons — to defend margin, and to fund a withdrawal queue larger
//! than the buffer — and they are the same operation with different
//! destinations. Building them separately would have meant two instructions
//! carrying the same Phoenix + Jupiter machinery, and twice the audit surface.
//!
//! WHY BOTH LEGS MOVE TOGETHER. The obvious way to fund margin is to sell
//! jitoSOL, and it is actively dangerous. The short loses money in a RALLY, so
//! that is when margin runs short; selling jitoSOL to cover it shrinks the long
//! leg while the short stays whole, leaving the vault NET SHORT into a rising
//! market. Losses then compound in exactly the scenario that triggered the
//! top-up. Reducing both legs by the same fraction keeps delta flat, so this can
//! never fight `rebalance_hedge`.
//!
//! PERMISSIONLESS WHEN MARGIN IS CRITICAL. `emergency_close` fires on NAV
//! drawdown — but a hedged book does not lose NAV in a rally, it loses MARGIN
//! while the offsetting jitoSOL gain sits where Phoenix cannot see it. Nothing
//! else watches that. Below `hard_margin_floor_bps` anyone may call this, which
//! is the point: the defence must not depend on the keeper being alive. A
//! permissionless caller may only route to `Margin` — allowing `Buffer` would
//! let a stranger repeatedly drain the position into the buffer.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{lots_to_usdc, PositionMode, Vault};
use crate::utils::{jupiter_swap, oracle, phoenix_cpi};

/// Where the freed capital goes.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ReduceDestination {
    /// Proceeds *and* the proportional margin land in the vault USDC ATA.
    /// This is the queue-funding shape: get as much spendable USDC out as the
    /// reduction honestly frees.
    Buffer = 0,
    /// Margin stays on the venue and the spot proceeds are posted on top.
    /// This is the defend-the-position shape: notional falls, collateral rises,
    /// so margin health improves from both directions at once.
    Margin = 1,
}

#[derive(Accounts)]
pub struct ReducePosition<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = vault.phoenix_initialized @ KsusdError::InvalidParams,
        constraint = vault.position_mode == PositionMode::Normal @ KsusdError::PositionNotOpen,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.jitosol_mint, token::authority = vault)]
    pub vault_jitosol_account: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.phoenix_canonical_ata @ KsusdError::InvalidParams)]
    pub vault_canonical_account: Box<Account<'info, TokenAccount>>,

    /// CHECK: Phoenix program.
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: Ember program.
    pub ember_program: UncheckedAccount<'info>,
    /// CHECK: Phoenix log authority.
    pub phoenix_log_authority: UncheckedAccount<'info>,
    /// CHECK: Phoenix global config — pinned via vault state.
    #[account(mut, address = vault.phoenix_global_config @ KsusdError::InvalidParams)]
    pub phoenix_global_config: UncheckedAccount<'info>,
    /// CHECK: vault's Phoenix trader — pinned via vault state.
    #[account(mut, address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: SOL-PERP orderbook — pinned via vault state.
    #[account(mut, address = vault.phoenix_market @ KsusdError::InvalidParams)]
    pub phoenix_market: UncheckedAccount<'info>,
    /// CHECK: perp asset map — pinned to the one recorded at `enable_phoenix` (PHX2).
    #[account(mut, address = vault.phoenix_perp_asset_map @ KsusdError::InvalidParams)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: Phoenix global vault (per canonical mint).
    #[account(mut)]
    pub global_vault: UncheckedAccount<'info>,
    /// CHECK: spline collection.
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: Phoenix withdraw queue.
    #[account(mut)]
    pub withdraw_queue: UncheckedAccount<'info>,
    /// CHECK: Ember state PDA.
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: Ember vault PDA.
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: canonical mint — pinned via vault state.
    #[account(mut, address = vault.canonical_mint @ KsusdError::InvalidParams)]
    pub canonical_mint: UncheckedAccount<'info>,
    /// CHECK: USDC mint — pinned via vault state.
    #[account(address = vault.usdc_mint @ KsusdError::InvalidParams)]
    pub usdc_mint: UncheckedAccount<'info>,

    /// CHECK: Pyth SOL/USD — values the position for the margin-health gate.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth jitoSOL/USD — on-chain floor for the jitoSOL→USDC swap.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,

    /// CHECK: Jupiter V6 program.
    pub jupiter_program: UncheckedAccount<'info>,

    /// Keeper, OR anyone at all once margin is below `hard_margin_floor_bps`.
    pub caller: Signer<'info>,
    pub token_program: Program<'info, Token>,
    // remaining_accounts: [0..arena_account_count] arenas; [arena..] Jupiter.
}

#[allow(clippy::too_many_arguments)]
pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, ReducePosition<'info>>,
    lots: u64,
    arena_account_count: u8,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    min_usdc_out: u64,
    jupiter_swap_data: Vec<u8>,
    destination: ReduceDestination,
) -> Result<()> {
    require!(lots > 0, KsusdError::InvalidParams);
    require!(ctx.accounts.vault.oracles_initialized, KsusdError::InvalidParams);

    // ── Position, from the venue ─────────────────────────────────────────────
    let (current_signed, quote_entry_before, collateral) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        let (lots, quote) =
            phoenix_cpi::read_trader_position(&trader_data, ctx.accounts.vault.phoenix_perp_asset_id);
        (lots, quote, phoenix_cpi::read_trader_quote_collateral(&trader_data))
    };
    require!(current_signed < 0, KsusdError::PositionNotOpen);
    let current_lots = current_signed.saturating_abs() as u64;
    require!(lots <= current_lots, KsusdError::InvalidParams);

    // ── Authority ────────────────────────────────────────────────────────────
    // Margin health = collateral / notional, in bps. Deliberately OUR ratio and
    // not Phoenix's maintenance-margin formula: reproducing their model on-chain
    // would couple this breaker to a number they can change, and a conservative
    // approximation we control is the safer dependency for an escape hatch.
    let sol_px = oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?;
    let notional = lots_to_usdc(current_lots, ctx.accounts.vault.perp_base_lot_lamports, sol_px);
    let health_bps = if notional == 0 {
        u64::MAX
    } else {
        ((collateral.max(0) as u128).saturating_mul(10_000) / notional).min(u64::MAX as u128) as u64
    };
    let floor = ctx.accounts.vault.hard_margin_floor_bps;
    let is_keeper = ctx
        .accounts
        .vault
        .is_authorized_keeper(&ctx.accounts.caller.key());

    if !is_keeper {
        require!(floor > 0, KsusdError::Unauthorized);
        require!(health_bps < floor as u64, KsusdError::MarginAboveFloor);
        // A stranger may only defend the position, never drain it.
        require!(
            destination == ReduceDestination::Margin,
            KsusdError::Unauthorized
        );
        // Nor liquidate it. Without this the only bound is the outstanding size,
        // so one call could unwind the entire book — ending the carry and paying
        // round-trip slippage on both legs — where a slice restores health. The
        // keeper is deliberately not bounded; it is trusted to close fully.
        let max_lots = crate::state::max_permissionless_reduce_lots(
            collateral,
            current_lots,
            ctx.accounts.vault.perp_base_lot_lamports,
            sol_px,
            ctx.accounts.vault.min_margin_bps,
        );
        require!(lots <= max_lots, KsusdError::InvalidParams);
    } else {
        // The keeper still cannot act on a paused vault; the permissionless path
        // deliberately can, because a pause must not disable the margin defence.
        ctx.accounts.vault.require_not_paused()?;
    }

    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];
    let vault_key = ctx.accounts.vault.key();

    let arena_n = arena_account_count as usize;
    require!(ctx.remaining_accounts.len() >= arena_n, KsusdError::InvalidParams);
    let arena_accs = &ctx.remaining_accounts[..arena_n];
    let jupiter_accs = &ctx.remaining_accounts[arena_n..];

    phoenix_cpi::require_pinned_ancillary(
        &ctx.accounts.ember_state.key(),
        &ctx.accounts.ember_vault.key(),
        &ctx.accounts.global_vault.key(),
        &ctx.accounts.spline_collection.key(),
        &ctx.accounts.phoenix_log_authority.key(),
        &ctx.accounts.vault.canonical_mint,
        &ctx.accounts.vault.phoenix_market,
    )?;

    // ── 1. Buy back `lots` of the short ──────────────────────────────────────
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
        phoenix_cpi::Side::Bid,
        lots,
        min_base_lots_to_fill,
        min_quote_lots_to_fill,
        client_order_id,
        true, // reduce_only — caps the fill at the outstanding short
        signer_seeds,
    )?;

    // How much actually came off. The spot leg is sized against THIS, not the
    // request: if the buy-back partially filled and we sold the full intended
    // slice of jitoSOL anyway, we would leave the book net short — the precise
    // failure this instruction exists to avoid.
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
        sol_px,
        ctx.accounts.vault.max_swap_slippage_bps,
    )?;
    let closed_lots = (current_signed as i128)
        .checked_sub(after_signed as i128)
        .ok_or(KsusdError::MathOverflow)?
        .unsigned_abs()
        .min(current_lots as u128) as u64;
    require!(closed_lots > 0, KsusdError::PerpFillIncomplete);

    // ── 2. Margin leg ────────────────────────────────────────────────────────
    // Buffer: pull out the same fraction of collateral we just de-risked.
    // Margin: leave it all on the venue — the notional just fell, so the same
    // collateral is already a healthier ratio.
    let jitosol_before = ctx.accounts.vault_jitosol_account.amount;
    let mut margin_withdrawn: u64 = 0;
    if destination == ReduceDestination::Buffer && collateral > 0 {
        margin_withdrawn = ((collateral as u128)
            .saturating_mul(closed_lots as u128)
            / current_lots.max(1) as u128)
            .min(u64::MAX as u128) as u64;
        if margin_withdrawn > 0 {
            phoenix_cpi::phoenix_withdraw(
                &ctx.accounts.phoenix_program.to_account_info(),
                &ctx.accounts.phoenix_log_authority.to_account_info(),
                &ctx.accounts.phoenix_global_config.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.phoenix_trader.to_account_info(),
                &ctx.accounts.perp_asset_map.to_account_info(),
                &ctx.accounts.global_vault.to_account_info(),
                &ctx.accounts.vault_canonical_account.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                arena_accs,
                &ctx.accounts.withdraw_queue.to_account_info(),
                margin_withdrawn,
                signer_seeds,
            )?;
            phoenix_cpi::ember_withdraw(
                &ctx.accounts.ember_program.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.ember_state.to_account_info(),
                &ctx.accounts.usdc_mint.to_account_info(),
                &ctx.accounts.canonical_mint.to_account_info(),
                &ctx.accounts.vault_usdc_account.to_account_info(),
                &ctx.accounts.vault_canonical_account.to_account_info(),
                &ctx.accounts.ember_vault.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                None, // whatever the Phoenix leg just delivered
                signer_seeds,
            )?;
        }
    }

    // ── 3. Sell the matching slice of the spot leg ───────────────────────────
    let jitosol_to_sell = (jitosol_before as u128)
        .saturating_mul(closed_lots as u128)
        / current_lots.max(1) as u128;
    let jitosol_to_sell = jitosol_to_sell.min(u64::MAX as u128) as u64;

    // BOTH LEGS OR NEITHER. Skipping the spot sale is not a lighter version of
    // this instruction, it is the same un-hedging failure mirrored: the short
    // shrinks while the whole spot leg stays, leaving the vault NET LONG. A
    // permissionless caller could otherwise pass empty swap data with `lots` set
    // to the entire position and strip the hedge off completely — and because
    // the price read below sits inside this branch, omitting the route skipped
    // the oracle staleness check along with it.
    require!(
        jitosol_to_sell == 0 || !jupiter_swap_data.is_empty(),
        KsusdError::InvalidParams
    );

    let mut usdc_from_spot: u64 = 0;
    let mut jitosol_sold: u64 = 0;
    if jitosol_to_sell > 0 {
        let jit_usd_1e8 =
            oracle::read_jitosol_usd_1e8(&ctx.accounts.jitosol_oracle.to_account_info())?;
        let expected_usdc = (jitosol_to_sell as u128)
            .checked_mul(jit_usd_1e8 as u128)
            .ok_or(KsusdError::MathOverflow)?
            .checked_div(100_000_000_000u128)
            .ok_or(KsusdError::MathOverflow)?;
        let slippage_bps = ctx.accounts.vault.max_swap_slippage_bps as u128;
        let oracle_floor = expected_usdc
            .checked_mul(10_000u128.saturating_sub(slippage_bps))
            .ok_or(KsusdError::MathOverflow)?
            .checked_div(10_000u128)
            .ok_or(KsusdError::MathOverflow)?
            .min(u64::MAX as u128) as u64;
        // The keeper's floor can only be TIGHTENED by the oracle, never loosened.
        let min_out = min_usdc_out.max(oracle_floor);

        ctx.accounts.vault_usdc_account.reload()?;
        let usdc_before = ctx.accounts.vault_usdc_account.amount;
        jupiter_swap::route_swap(
            &ctx.accounts.jupiter_program.to_account_info(),
            jupiter_swap_data,
            jupiter_accs,
            &vault_key,
            signer_seeds,
        )?;
        ctx.accounts.vault_usdc_account.reload()?;
        ctx.accounts.vault_jitosol_account.reload()?;
        let usdc_after = ctx.accounts.vault_usdc_account.amount;
        jupiter_swap::require_min_received(usdc_before, usdc_after, min_out)?;
        usdc_from_spot = usdc_after.saturating_sub(usdc_before);

        // Bound the SOURCE too. `require_min_received` only watches the
        // destination, so without this a route could sell MORE jitoSOL than the
        // slice we authorised and still satisfy the floor — un-hedging the book
        // while looking like a good fill (finding F8, inverted).
        let jitosol_spent = jitosol_before.saturating_sub(ctx.accounts.vault_jitosol_account.amount);
        require!(jitosol_spent <= jitosol_to_sell, KsusdError::SlippageExceeded);
        jitosol_sold = jitosol_spent;
    }

    // ── 4. Route the proceeds ────────────────────────────────────────────────
    let mut margin_added: u64 = 0;
    if destination == ReduceDestination::Margin && usdc_from_spot > 0 {
        margin_added = usdc_from_spot;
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
            margin_added,
            signer_seeds,
        )?;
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
            margin_added,
            signer_seeds,
        )?;
    }

    // ── 5. State ─────────────────────────────────────────────────────────────
    let now = Clock::get()?.unix_timestamp;
    let vault = &mut ctx.accounts.vault;
    vault.position_base_amount = after_signed;
    vault.usdc_margin_posted = vault
        .usdc_margin_posted
        .saturating_sub(margin_withdrawn)
        .saturating_add(margin_added);

    // A full de-lever is a close. Return to Idle so the dwell clock and the
    // regime rule behave as they would after `close_position`.
    if after_signed == 0 {
        vault.position_mode = PositionMode::Idle;
        vault.last_mode_change_ts = now;
    }

    msg!(
        "reduce_position: closed {} of {} lots, sold {} jitoSOL, margin -{} +{}, dest={:?}",
        closed_lots, current_lots, jitosol_sold, margin_withdrawn, margin_added, destination
    );
    emit!(PositionReduced {
        requested_lots: lots,
        closed_lots,
        before_base_lots: current_signed,
        after_base_lots: after_signed,
        jitosol_sold,
        usdc_from_spot,
        margin_withdrawn,
        margin_added,
        health_bps_before: health_bps,
        permissionless: !is_keeper,
        timestamp: now,
    });
    Ok(())
}

#[event]
pub struct PositionReduced {
    pub requested_lots: u64,
    pub closed_lots: u64,
    pub before_base_lots: i64,
    pub after_base_lots: i64,
    pub jitosol_sold: u64,
    pub usdc_from_spot: u64,
    pub margin_withdrawn: u64,
    pub margin_added: u64,
    pub health_bps_before: u64,
    /// True when this ran on the margin-floor escape hatch rather than the keeper.
    pub permissionless: bool,
    pub timestamp: i64,
}
