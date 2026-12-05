//! Emergency close — same Phoenix unwind as `close_position`, but callable
//! (permissionlessly) once the NAV-drawdown guard or an admin pause has fired.
//! Normal-mode only (reverse is retired). On the drawdown-tripped path it
//! auto-pauses the vault on exit.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};
use crate::utils::{jupiter_swap, oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct EmergencyClose<'info> {
    #[account(mut, seeds = [Vault::SEED], bump = vault.bump)]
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
    /// CHECK: Phoenix global vault.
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
    /// CHECK: Pyth jitoSOL/USD — pinned via vault state. Used to derive an
    /// on-chain floor on the jitoSOL→USDC swap; because this crank is
    /// permissionless, the min-out cannot be caller-supplied.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth SOL/USD oracle — pinned via vault state. Needed to bound the
    /// perp fill price against the mark (PHX1); the buy-back is the leg an
    /// unbounded caller could otherwise execute at any price the book offers.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,

    /// CHECK: Jupiter program.
    pub jupiter_program: UncheckedAccount<'info>,

    /// Permissionless crank.
    pub cranker: Signer<'info>,
    pub token_program: Program<'info, Token>,
    // remaining_accounts: [0..arena_account_count] arenas; [arena..] Jupiter swap.
}

pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, EmergencyClose<'info>>,
    arena_account_count: u8,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    jupiter_swap_data: Vec<u8>,
) -> Result<()> {
    require!(
        ctx.accounts.vault.position_mode == PositionMode::Normal,
        KsusdError::PositionNotOpen
    );

    // Validate the drawdown guard has tripped (or the vault is admin-paused).
    let now = Clock::get()?.unix_timestamp;
    let nav_stale = now.saturating_sub(ctx.accounts.vault.last_nav_attest_ts) > 30 * 60;
    let current_price = ctx.accounts.vault.share_price_1e9();
    let peak = ctx.accounts.vault.peak_share_price_1e9.max(1);
    let drawdown_bps = ((peak.saturating_sub(current_price)) as u128 * 10_000) / peak as u128;
    let dd_tripped = drawdown_bps >= ctx.accounts.vault.emergency_close_dd_bps as u128;
    if dd_tripped && !ctx.accounts.vault.paused {
        require!(!nav_stale, KsusdError::NavStale);
        require!(
            ctx.accounts.vault.consecutive_dd_settles_observed
                >= ctx.accounts.vault.consecutive_dd_settles_required,
            KsusdError::DrawdownTriggerLatent
        );
    } else if !ctx.accounts.vault.paused {
        return err!(KsusdError::EmergencyDrawdown);
    }
    let dd_initiated = dd_tripped && !ctx.accounts.vault.paused;

    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];
    // Jupiter requires the swap's user authority to sign, and that is this
    // vault PDA. Passed to route_swap so it can mark the vault's own meta as a
    // signer for invoke_signed — it cannot be one on the outer transaction.
    let vault_key = ctx.accounts.vault.key();
    let position_base = ctx.accounts.vault.position_base_amount;

    // Pin the ancillary Phoenix/Ember custody accounts before any CPI (F7). This
    // path is permissionless, so account substitution is a real theft surface if
    // Phoenix/Ember didn't re-derive their own PDAs — verify them here.
    phoenix_cpi::require_pinned_ancillary(
        &ctx.accounts.ember_state.key(),
        &ctx.accounts.ember_vault.key(),
        &ctx.accounts.global_vault.key(),
        &ctx.accounts.spline_collection.key(),
        &ctx.accounts.phoenix_log_authority.key(),
        &ctx.accounts.vault.canonical_mint,
        &ctx.accounts.vault.phoenix_market,
    )?;

    let arena_n = arena_account_count as usize;
    require!(ctx.remaining_accounts.len() >= arena_n, KsusdError::InvalidParams);
    let arena_accs = &ctx.remaining_accounts[..arena_n];
    let jupiter_accs = &ctx.remaining_accounts[arena_n..];

    // 1. Reduce-only Bid to close the short.
    //
    // Sized from the VENUE, like the collateral leg below. The size leg used to
    // trust `vault.position_base_amount` while the margin leg read the trader
    // account — an odd split, given this is the permissionless escape hatch and
    // the whole reason the margin leg is chain-truthed is that cached state may
    // be wrong exactly when this path is needed.
    let (venue_lots_before, quote_entry_before) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_position(
            &trader_data,
            ctx.accounts.vault.phoenix_perp_asset_id,
        )
    };
    let close_lots = if venue_lots_before != 0 {
        venue_lots_before.saturating_abs() as u64
    } else {
        position_base.saturating_abs() as u64
    };
    if close_lots > 0 {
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
            close_lots,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
            client_order_id,
            true,
            signer_seeds,
        )?;
    }

    // Withdraw what is ACTUALLY on the venue, not what was posted at open — the
    // same defect fixed in `close_position`, and worse here. This path is the
    // permissionless escape hatch: if it reverts because funding/fees left the
    // trader holding a few units less than `usdc_margin_posted`, the vault has
    // NO working exit from Normal and `init_wind_down` is the only recourse.
    let available_collateral = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_quote_collateral(&trader_data)
    };
    let margin_to_withdraw = if available_collateral > 0 { available_collateral as u64 } else { 0 };

    // 2. Withdraw Phoenix margin → Ember → USDC.
    if margin_to_withdraw > 0 {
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
            margin_to_withdraw,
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
            None,
            signer_seeds,
        )?;
    }

    // 3. Swap jitoSOL → USDC with an ORACLE-DERIVED slippage floor. This crank
    //    is permissionless, so the min-out cannot be caller-supplied (a
    //    malicious route + min=0 would drain the spot leg). We derive the floor
    //    from the pinned jitoSOL/USD oracle and the vault's configured slippage,
    //    then assert the realized USDC delta clears it.
    let jitosol_bal = ctx.accounts.vault_jitosol_account.amount;
    if jitosol_bal > 0 && !jupiter_swap_data.is_empty() {
        let jitosol_usd_1e8 =
            oracle::read_jitosol_usd_1e8(&ctx.accounts.jitosol_oracle.to_account_info())?;
        // jitoSOL has 9 decimals, USDC has 6, the oracle price is 1e8-scaled:
        //   usdc_6 = jitosol_9 * price_1e8 / 1e11
        let expected_usdc = (jitosol_bal as u128)
            .checked_mul(jitosol_usd_1e8 as u128)
            .ok_or(KsusdError::MathOverflow)?
            .checked_div(100_000_000_000u128)
            .ok_or(KsusdError::MathOverflow)?;
        let slippage_bps = ctx.accounts.vault.max_swap_slippage_bps as u128;
        let min_usdc_out = expected_usdc
            .checked_mul(10_000u128.saturating_sub(slippage_bps))
            .ok_or(KsusdError::MathOverflow)?
            .checked_div(10_000u128)
            .ok_or(KsusdError::MathOverflow)?
            .min(u64::MAX as u128) as u64;

        // Snapshot AFTER the Ember margin return (step 2) so the delta measures
        // swap proceeds only, not the margin that already landed in this ATA.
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
        let usdc_after = ctx.accounts.vault_usdc_account.amount;
        jupiter_swap::require_min_received(usdc_before, usdc_after, min_usdc_out)?;
    }

    // 4. Update state from the venue.
    //
    // Same partial-fill defect as `close_position`, and more dangerous here: this
    // is the permissionless breaker, so it runs in exactly the thin, fast markets
    // where a reduce-only Bid is most likely to fill short. Recording a blind zero
    // would mark the vault flat mid-crisis while a live short kept losing.
    let (venue_lots_after, quote_entry_after) = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_position(
            &trader_data,
            ctx.accounts.vault.phoenix_perp_asset_id,
        )
    };

    // What it filled AT, bounded by the program rather than the caller (PHX1).
    phoenix_cpi::assert_fill_price_within(
        venue_lots_before,
        quote_entry_before,
        venue_lots_after,
        quote_entry_after,
        ctx.accounts.vault.perp_base_lot_lamports,
        oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?,
        ctx.accounts.vault.max_swap_slippage_bps,
    )?;

    let vault = &mut ctx.accounts.vault;
    vault.position_base_amount = venue_lots_after;
    if venue_lots_after == 0 {
        vault.position_mode = PositionMode::Idle;
        vault.usdc_margin_posted = 0;
        vault.last_mode_change_ts = now;
    } else {
        // Stay Normal so the residue remains visible and this path can be called
        // again — it is permissionless, so anyone can finish the unwind.
        msg!(
            "emergency_close: PARTIAL fill — {} base lots still open; re-run to finish",
            venue_lots_after
        );
    }
    if dd_initiated {
        vault.paused = true;
    }

    msg!("emergency_close: drawdown_bps={}, closed {} base lots, vault paused={}",
        drawdown_bps, close_lots, vault.paused);
    Ok(())
}
