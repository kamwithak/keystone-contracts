use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::errors::KsusdError;
use crate::state::{Vault, WithdrawalRequest};

/// Process a queued WithdrawalRequest. Permissionless — anyone can crank —
/// but enforces strict FIFO so a malicious cranker can't skip head-of-queue.
///
/// Hardening vs original:
///   - Strict FIFO: only the request with `request_id == queue_processed_through`
///     can be processed (#14).
///   - Pause-blocked (#15).
///   - Price-at-process haircut: if NAV has fallen since the request, payout
///     is capped at `current_share_price × shares_burned` so losses are
///     correctly socialized (#18).
///   - CEI ordering: state updates before transfer (#52).
#[derive(Accounts)]
pub struct ProcessWithdrawal<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [
            WithdrawalRequest::SEED,
            vault.key().as_ref(),
            withdrawal_request.request_id.to_le_bytes().as_ref(),
        ],
        bump = withdrawal_request.bump,
        close = recipient_for_rent,
    )]
    pub withdrawal_request: Box<Account<'info, WithdrawalRequest>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        address = withdrawal_request.user_usdc_account,
        token::mint = vault.usdc_mint,
    )]
    pub user_usdc_account: Box<Account<'info, TokenAccount>>,

    /// Rent refund recipient — the original requester.
    #[account(
        mut,
        address = withdrawal_request.user,
    )]
    /// CHECK: address verified via the WithdrawalRequest record.
    pub recipient_for_rent: UncheckedAccount<'info>,

    pub cranker: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<ProcessWithdrawal>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    vault.require_not_paused()?;

    let request = &ctx.accounts.withdrawal_request;

    // Strict FIFO.
    require!(
        request.request_id == vault.queue_processed_through,
        KsusdError::WithdrawalNotNextInQueue
    );

    // Price-at-process haircut (#18): pay min(requested, current-price-claim).
    // If NAV is up since request, user still gets their locked usdc_owed.
    // If NAV is down, payout is capped so remaining holders don't subsidize.
    let current_price_1e9 = vault.share_price_1e9();
    let current_claim = (request.shares_burned as u128)
        .checked_mul(current_price_1e9 as u128)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(1_000_000_000u128)
        .ok_or(KsusdError::MathOverflow)? as u64;
    let usdc_payable = request.usdc_owed.min(current_claim);

    require!(
        ctx.accounts.vault_usdc_account.amount >= usdc_payable,
        KsusdError::InsufficientLiquidityBuffer
    );

    // CEI: state mutations first.
    vault.queue_pending_usdc = vault
        .queue_pending_usdc
        .checked_sub(request.usdc_owed)
        .ok_or(KsusdError::MathOverflow)?;
    vault.cached_nav_usdc = vault
        .cached_nav_usdc
        .checked_sub(usdc_payable)
        .ok_or(KsusdError::MathOverflow)?;
    vault.queue_processed_through = vault
        .queue_processed_through
        .checked_add(1)
        .ok_or(KsusdError::MathOverflow)?;

    // Transfer USDC.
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
        usdc_payable,
    )?;

    emit!(WithdrawalProcessed {
        user: request.user,
        request_id: request.request_id,
        usdc_requested: request.usdc_owed,
        usdc_paid: usdc_payable,
        cranker: ctx.accounts.cranker.key(),
        timestamp: Clock::get()?.unix_timestamp,
    });

    Ok(())
}

#[event]
pub struct WithdrawalProcessed {
    pub user: Pubkey,
    pub request_id: u64,
    pub usdc_requested: u64,
    pub usdc_paid: u64,
    pub cranker: Pubkey,
    pub timestamp: i64,
}
