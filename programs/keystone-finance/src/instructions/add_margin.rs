//! Top up the Phoenix (Ember) perp margin on a live position.
//!
//! WHY THIS EXISTS
//! The book is delta-neutral, but the two legs live in different places: the
//! jitoSOL spot leg sits in the vault, the margin sits on Phoenix. Phoenix can
//! only see its own side. When SOL rallies the short loses on Phoenix while the
//! jitoSOL gains here, so Phoenix will liquidate a position that is not
//! economically at risk — realising a loss on a book that was fully hedged.
//!
//! `emergency_close` does NOT catch this: it triggers on NAV drawdown, and in a
//! delta-neutral rally NAV does not fall. The vault reads healthy right up to
//! liquidation. Measured on 730 days of SOL, a 10x short is inside a
//! liquidating intraday move on ~139 of them, so a static buffer is not a
//! defence — the keeper has to be able to add collateral.
//!
//! Keeper-gated, `Normal` mode only. Mirrors steps 2-3 of `open_position`:
//!   1. Ember `deposit`  usdc_amount USDC -> canonical (PhUsd)
//!   2. Phoenix `DepositFunds` canonical -> the vault's trader margin
//! No swap, no order, no oracle read.
//!
//! NAV COUPLING (read before changing the guards): `attest_nav` builds its
//! upper sanity bound with `margin_envelope = usdc_margin_posted * 2`, and
//! deliberately EXCLUDES margin from the lower bound. Moving X USDC into margin
//! therefore drops `idle` by X while raising the envelope by 2X — the ceiling
//! net rises by X. That is directionally correct (the margin is still vault
//! money) but it does mean the keeper widens its own attestation headroom by
//! posting margin, which is why the ceiling below is not optional.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};
use crate::utils::phoenix_cpi;

#[derive(Accounts)]
pub struct AddMargin<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = !vault.paused @ KsusdError::Paused,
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

    /// Vault's canonical collateral-token ATA (the Phoenix margin token).
    #[account(mut, address = vault.phoenix_canonical_ata @ KsusdError::InvalidParams)]
    pub vault_canonical_account: Box<Account<'info, TokenAccount>>,

    // ─── Ember ───────────────────────────────────────────────────────────────
    /// CHECK: Ember program.
    pub ember_program: UncheckedAccount<'info>,
    /// CHECK: Ember state PDA — pinned in `require_pinned_ancillary`.
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: Ember vault PDA — pinned in `require_pinned_ancillary`.
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: Ember canonical mint — pinned via vault state.
    #[account(mut, address = vault.canonical_mint @ KsusdError::InvalidParams)]
    pub canonical_mint: UncheckedAccount<'info>,
    /// CHECK: USDC mint — pinned via vault state.
    #[account(address = vault.usdc_mint @ KsusdError::InvalidParams)]
    pub usdc_mint: UncheckedAccount<'info>,

    // ─── Phoenix ─────────────────────────────────────────────────────────────
    /// CHECK: Phoenix program.
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: Phoenix log authority — pinned in `require_pinned_ancillary`.
    pub phoenix_log_authority: UncheckedAccount<'info>,
    /// CHECK: Phoenix global config — pinned via vault state.
    #[account(mut, address = vault.phoenix_global_config @ KsusdError::InvalidParams)]
    pub phoenix_global_config: UncheckedAccount<'info>,
    /// CHECK: the vault's Phoenix trader account — pinned via vault state.
    #[account(mut, address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: Phoenix global vault (per canonical mint) — PDA ["vault", mint].
    #[account(mut)]
    pub global_vault: UncheckedAccount<'info>,

    // Carried only so `require_pinned_ancillary` can run the same checks the
    // open/close paths do (F7). Neither CPI below touches them.
    /// CHECK: SOL-PERP orderbook — pinned via vault state.
    #[account(address = vault.phoenix_market @ KsusdError::InvalidParams)]
    pub phoenix_market: UncheckedAccount<'info>,
    /// CHECK: spline collection — PDA ["spline", market].
    pub spline_collection: UncheckedAccount<'info>,

    /// Keeper-gated.
    pub keeper: Signer<'info>,
    pub token_program: Program<'info, Token>,
    // remaining_accounts:
    //   [0..arena_account_count]  Phoenix arena slices
    //                             (global_trader_index[] + active_trader_buffer[])
}

pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, AddMargin<'info>>,
    usdc_amount: u64,
    arena_account_count: u8,
) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(usdc_amount > 0, KsusdError::ZeroDeposit);

    // Buffer guard: margin must never be funded out of the withdrawal buffer.
    // Counts lent USDC toward the total buffer; still refuses to eat the raw
    // instant tranche. Defending the short must not close the exit.
    let idle = ctx.accounts.vault_usdc_account.amount;
    let max_spendable = ctx.accounts.vault.spendable_idle_usdc(idle);
    require!(usdc_amount <= max_spendable, KsusdError::LendingBreachesBuffer);

    // Ceiling: bound total venue exposure (see `Vault::margin_cap_usdc`).
    let new_margin = ctx
        .accounts
        .vault
        .usdc_margin_posted
        .checked_add(usdc_amount)
        .ok_or(KsusdError::MathOverflow)?;
    require!(
        new_margin <= ctx.accounts.vault.margin_cap_usdc(),
        KsusdError::MarginExceedsCap
    );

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

    let arena_n = arena_account_count as usize;
    require!(
        ctx.remaining_accounts.len() >= arena_n,
        KsusdError::InvalidParams
    );
    let arena_accs = &ctx.remaining_accounts[..arena_n];

    let vault_bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[vault_bump]]];

    // 1. Ember deposit: USDC → canonical.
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
        usdc_amount,
        signer_seeds,
    )?;

    // 2. Phoenix DepositFunds: canonical → trader margin.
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
        usdc_amount,
        signer_seeds,
    )?;

    // `open_position` ASSIGNS this field; here it must accumulate.
    let vault = &mut ctx.accounts.vault;
    vault.usdc_margin_posted = new_margin;

    msg!(
        "add_margin: +{} USDC posted; total margin={}",
        usdc_amount,
        vault.usdc_margin_posted
    );
    emit!(MarginAdded {
        usdc_amount,
        total_margin_usdc: vault.usdc_margin_posted,
        effective_nav_usdc: vault.effective_nav_usdc(),
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct MarginAdded {
    pub usdc_amount: u64,
    pub total_margin_usdc: u64,
    pub effective_nav_usdc: u64,
    pub timestamp: i64,
}
