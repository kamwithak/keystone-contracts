//! Admin-only switch: enter WindDown mode. After this, deposits and new opens
//! are permanently blocked; shareholders claim pro-rata USDC via
//! `claim_wind_down`. There is no escape — only used if the strategy is
//! permanently broken and the vault needs an orderly shutdown.

use anchor_lang::prelude::*;

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};

#[derive(Accounts)]
pub struct InitWindDown<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,

    pub admin: Signer<'info>,
}

pub fn handler(ctx: Context<InitWindDown>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    // Strategy must already be flat. Otherwise admin should close first.
    require!(
        vault.position_mode == PositionMode::Idle,
        KsusdError::PositionAlreadyOpen
    );
    // Lending must be flat too. `claim_wind_down` pays from the vault's USDC
    // ATA but sizes the payout off `effective_nav_usdc()`, which counts the
    // Kamino basis — so entering here with USDC lent makes the lent fraction
    // unclaimable. `unlend_usdc` is keeper-only, while WindDown is exactly
    // when the keeper stands down, so there would be no key left to recover it.
    require!(
        vault.usdc_lent_kamino == 0,
        KsusdError::WindDownRequiresUnlent
    );
    vault.position_mode = PositionMode::WindDown;
    vault.paused = true;
    msg!("Vault entered WindDown mode.");
    emit!(WindDownInitiated {
        nav_snapshot_usdc: vault.cached_nav_usdc,
        total_shares: vault.total_shares,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct WindDownInitiated {
    pub nav_snapshot_usdc: u64,
    pub total_shares: u64,
    pub timestamp: i64,
}
