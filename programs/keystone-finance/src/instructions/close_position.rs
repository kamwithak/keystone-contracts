//! Close normal-basis position on Phoenix (Ember). Mirror of open_position:
//! 1. Phoenix `PlaceMarketOrder` Side::Bid + ReduceOnly to buy back the short.
//! 2. Phoenix `WithdrawFunds` the canonical margin token back to the ATA.
//! 3. Ember `withdraw` canonical → USDC.
//! 4. Swap the unlevered jitoSOL → USDC via Jupiter V6.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};
use crate::utils::{jupiter_swap, oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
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
    /// CHECK: Pyth jitoSOL/USD — pinned via vault state. Used to derive an
    /// on-chain floor on the jitoSOL→USDC swap.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth SOL/USD oracle — pinned via vault state. Needed to bound the
    /// perp fill price against the mark (PHX1); the buy-back is the leg an
    /// unbounded caller could otherwise execute at any price the book offers.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,

    /// CHECK: Jupiter V6 program.
    pub jupiter_program: UncheckedAccount<'info>,

    /// Permissionless crank.
    pub keeper: Signer<'info>,
    pub token_program: Program<'info, Token>,
    // remaining_accounts: [0..arena_account_count] Phoenix arenas; [arena..] Jupiter swap.
}

#[allow(clippy::too_many_arguments)]
pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, ClosePosition<'info>>,
    arena_account_count: u8,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    min_usdc_out: u64,
    jupiter_swap_data: Vec<u8>,
) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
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
    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];
    // Jupiter requires the swap's user authority to sign, and that is this
    // vault PDA. Passed to route_swap so it can mark the vault's own meta as a
    // signer for invoke_signed — it cannot be one on the outer transaction.
    let vault_key = ctx.accounts.vault.key();
    let position_base = ctx.accounts.vault.position_base_amount;

    let arena_n = arena_account_count as usize;
    require!(ctx.remaining_accounts.len() >= arena_n, KsusdError::InvalidParams);
    let arena_accs = &ctx.remaining_accounts[..arena_n];
    let jupiter_accs = &ctx.remaining_accounts[arena_n..];

    // 1. Reduce-only Bid to close the short.
    //
    // Size from the VENUE, not from `vault.position_base_amount`. Cached state
    // is what we believe; the trader account is what is actually outstanding,
    // and the two can disagree after a partial fill. Fall back to the cached
    // value only if the venue reads zero while we believe we hold something —
    // that combination means the position map has no entry for this asset, and
    // reverting is safer than silently skipping the buy-back.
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
    require!(close_lots > 0, KsusdError::PositionNotOpen);
    let now = Clock::get()?.unix_timestamp;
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
        true, // reduce_only
        signer_seeds,
    )?;

    // Withdraw what is ACTUALLY on the venue, not what we posted at open.
    // Funding and fees move the trader's collateral between open and close, and
    // both directions were wrong:
    //   - less than posted (fees, funding paid) -> Phoenix rejects the
    //     withdrawal with InsufficientMargin, this instruction reverts, and the
    //     vault is STUCK IN NORMAL. Measured on a fork: 20.000000 posted vs
    //     19.999734 available after a single settle — a 266-unit gap was enough
    //     to brick the only exit.
    //   - more than posted (funding received on the short, which is the whole
    //     point of the trade) -> the surplus is stranded on the venue.
    // `read_trader_quote_collateral` reads it in the same 6dp units as the
    // deposit. Runs after the reduce-only fill above, so PnL is already realized.
    let available_collateral = {
        let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
        phoenix_cpi::read_trader_quote_collateral(&trader_data)
    };
    let margin_to_withdraw = if available_collateral > 0 { available_collateral as u64 } else { 0 };

    // 2. Phoenix WithdrawFunds: canonical margin back to the ATA.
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

        // 3. Ember withdraw canonical → USDC (all).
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
            None, // withdraw all
            signer_seeds,
        )?;
    }

    // 4. Swap the unlevered jitoSOL back to USDC, with an oracle-derived floor
    //    (defense-in-depth vs a compromised keeper supplying a lax min_usdc_out).
    let jitosol_bal = ctx.accounts.vault_jitosol_account.amount;
    if jitosol_bal > 0 && !jupiter_swap_data.is_empty() {
        let jit_usd_1e8 =
            oracle::read_jitosol_usd_1e8(&ctx.accounts.jitosol_oracle.to_account_info())?;
        // usdc_6 = jitosol_9 * price_1e8 / 1e11
        let expected_usdc = (jitosol_bal as u128)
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
        let min_out = min_usdc_out.max(oracle_floor);

        // Snapshot after the Ember margin return so the delta measures swap
        // proceeds only, not the margin already sitting in this ATA.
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
        jupiter_swap::require_min_received(usdc_before, usdc_after, min_out)?;
    }

    // 5. Update vault state — from the venue, never assumed.
    //
    // This used to set `position_base_amount = 0` unconditionally. A reduce-only
    // Bid can PARTIALLY fill (thin book, `match_limit`, a moving mark), and the
    // blind zero then told the vault it was flat while the venue still carried a
    // short. Everything downstream inherits that lie: NAV omits a live position,
    // `attest_nav`'s oracle band is computed without it, and `open_position` —
    // which only gates on `position_mode == Idle` — would happily stack a second
    // short on top of the first.
    //
    // So re-read and record what is actually outstanding. The vault returns to
    // Idle only when the venue agrees it is flat; otherwise it stays Normal with
    // the true residue, and the next close (or `rebalance_hedge`) finishes the job.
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
        msg!(
            "close_position: PARTIAL fill — {} base lots still open at the venue; vault stays Normal",
            venue_lots_after
        );
    }

    msg!("close_position(Normal): bought back {} base lots, unwound margin + jitoSOL", close_lots);
    emit!(PositionClosed {
        mode: PositionMode::Normal,
        base_amount_closed: close_lots as i64,
        timestamp: now,
    });
    Ok(())
}

#[event]
pub struct PositionClosed {
    pub mode: PositionMode,
    pub base_amount_closed: i64,
    pub timestamp: i64,
}
