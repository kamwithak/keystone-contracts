//! One-time admin setup that wires the vault to a Kamino USDC reserve and
//! creates the vault's cToken ATA. After this, `lend_idle_usdc` /
//! `unlend_usdc` are callable.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::Vault;

#[derive(Accounts)]
pub struct EnableLending<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// CHECK: Kamino USDC reserve. Stored on vault; pinned on subsequent
    /// lend/unlend ix via `address = vault.kamino_lend_reserve`.
    pub kamino_usdc_reserve: UncheckedAccount<'info>,

    /// Kamino's cToken mint for the USDC reserve.
    pub kamino_collateral_mint: Box<Account<'info, Mint>>,

    /// Vault-side cToken ATA (canonical). Idle-USDC lending lands here.
    #[account(
        init,
        payer = admin,
        associated_token::mint = kamino_collateral_mint,
        associated_token::authority = vault,
    )]
    pub vault_lend_collateral_ata: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub admin: Signer<'info>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn handler(ctx: Context<EnableLending>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(
        !vault.kamino_lending_initialized,
        KsusdError::InvalidParams
    );

    vault.kamino_lend_reserve = ctx.accounts.kamino_usdc_reserve.key();
    vault.vault_lend_collateral_ata = ctx.accounts.vault_lend_collateral_ata.key();
    vault.kamino_lending_initialized = true;
    vault.usdc_lent_kamino = 0;

    msg!(
        "Lending enabled: reserve={}, vault_cToken={}",
        vault.kamino_lend_reserve,
        vault.vault_lend_collateral_ata
    );
    emit!(LendingEnabled {
        kamino_reserve: vault.kamino_lend_reserve,
        vault_collateral_ata: vault.vault_lend_collateral_ata,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct LendingEnabled {
    pub kamino_reserve: Pubkey,
    pub vault_collateral_ata: Pubkey,
    pub timestamp: i64,
}
