//! Admin-only wiring of Pyth oracle accounts. Sets `vault.sol_oracle` and
//! `vault.jitosol_oracle` — pinned afterwards as address constraints on every
//! ix that reads a price.
//!
//! These can be re-set (e.g. Pyth account migration) by admin. Until set,
//! `attest_nav` and `settle` skip the depeg / oracle-derived sanity checks
//! and only the per-hour NAV cap protects against keeper deviation.

use anchor_lang::prelude::*;

use crate::errors::KsusdError;
use crate::state::Vault;

#[derive(Accounts)]
pub struct SetOracles<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,

    /// CHECK: Pyth SOL/USD pull-oracle account. Helper validates ownership at use site.
    pub sol_oracle: UncheckedAccount<'info>,

    /// CHECK: Pyth jitoSOL/USD pull-oracle account.
    pub jitosol_oracle: UncheckedAccount<'info>,

    /// CHECK: Jito stake pool account; address + owner validated on read.
    pub jito_stake_pool: UncheckedAccount<'info>,

    pub admin: Signer<'info>,
}

pub fn handler(ctx: Context<SetOracles>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    vault.sol_oracle = ctx.accounts.sol_oracle.key();
    vault.jitosol_oracle = ctx.accounts.jitosol_oracle.key();
    vault.jito_stake_pool = ctx.accounts.jito_stake_pool.key();
    vault.oracles_initialized = true;
    msg!(
        "Oracles set: sol={}, jitosol={}",
        vault.sol_oracle,
        vault.jitosol_oracle
    );
    emit!(OraclesSet {
        sol_oracle: vault.sol_oracle,
        jitosol_oracle: vault.jitosol_oracle,
        jito_stake_pool: vault.jito_stake_pool,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct OraclesSet {
    pub sol_oracle: Pubkey,
    pub jitosol_oracle: Pubkey,
    pub jito_stake_pool: Pubkey,
    pub timestamp: i64,
}
