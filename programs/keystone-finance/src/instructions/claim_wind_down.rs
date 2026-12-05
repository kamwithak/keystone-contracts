//! Pro-rata USDC claim during WindDown. Burns shares, pays out
//! `(cached_nav_usdc × shares / total_shares)` from the vault's USDC ATA.
//! Skips queue + pause checks (queue is irrelevant after wind-down).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};

#[derive(Accounts)]
pub struct ClaimWindDown<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = vault.position_mode == PositionMode::WindDown @ KsusdError::WindDownActive,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        address = vault.ksusd_mint,
    )]
    pub ksusd_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        token::mint = vault.ksusd_mint,
        token::authority = user,
    )]
    pub user_ksusd_account: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
    )]
    pub user_usdc_account: Box<Account<'info, TokenAccount>>,

    pub user: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<ClaimWindDown>, shares: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(shares > 0, KsusdError::InsufficientShares);
    require!(
        ctx.accounts.user_ksusd_account.amount >= shares,
        KsusdError::InsufficientShares
    );
    require!(vault.total_shares > 0, KsusdError::InsufficientShares);

    // Use effective_nav (cached − queue_pending) so the pro-rata pot excludes
    // USDC already locked for queued withdrawals. Using `cached_nav_usdc`
    // directly here over-credits early claimants when wind-down is entered with
    // non-zero pending, stranding later claimants. (Audit M-H finding.)
    let basis = vault.effective_nav_usdc();
    let usdc_owed = (basis as u128)
        .checked_mul(shares as u128)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(vault.total_shares as u128)
        .ok_or(KsusdError::MathOverflow)? as u64;

    // B7: dust guard. A share count so small it rounds to 0 USDC payout
    // would still burn the user's shares for nothing — reject cleanly.
    require!(usdc_owed > 0, KsusdError::InsufficientShares);
    require!(
        ctx.accounts.vault_usdc_account.amount >= usdc_owed,
        KsusdError::InsufficientLiquidityBuffer
    );

    // CEI: state updates first.
    vault.cached_nav_usdc = vault
        .cached_nav_usdc
        .checked_sub(usdc_owed)
        .ok_or(KsusdError::MathOverflow)?;
    vault.total_shares = vault
        .total_shares
        .checked_sub(shares)
        .ok_or(KsusdError::MathOverflow)?;

    token::burn(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Burn {
                mint: ctx.accounts.ksusd_mint.to_account_info(),
                from: ctx.accounts.user_ksusd_account.to_account_info(),
                authority: ctx.accounts.user.to_account_info(),
            },
        ),
        shares,
    )?;

    let bump = vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[bump]]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.vault_usdc_account.to_account_info(),
                to: ctx.accounts.user_usdc_account.to_account_info(),
                authority: vault.to_account_info(),
            },
            signer_seeds,
        ),
        usdc_owed,
    )?;

    emit!(WindDownClaimed {
        user: ctx.accounts.user.key(),
        shares_burned: shares,
        usdc_paid: usdc_owed,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct WindDownClaimed {
    pub user: Pubkey,
    pub shares_burned: u64,
    pub usdc_paid: u64,
    pub timestamp: i64,
}
