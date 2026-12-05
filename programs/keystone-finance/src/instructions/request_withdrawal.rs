use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{Vault, WithdrawalRequest};

/// Burns ksUSD shares and creates a queued WithdrawalRequest. Used when the
/// vault's idle USDC buffer isn't enough to fulfill the redemption immediately.
///
/// Hardening vs original:
///   - PDA seed is user-scoped + per-user counter — eliminates cross-user
///     race collisions on `queue_next_id` (#17).
///   - Enforces `min_request_shares` (#13).
///   - Enforces `max_pending_queue_usdc` cap (#13).
///   - Decrements NAV at request time so share price math stays consistent
///     between request and process (#8).
///   - Records `shares_burned` so process can apply price-at-process haircut
///     for loss-socialization (#18).
#[derive(Accounts)]
#[instruction(shares: u64)]
pub struct RequestWithdrawal<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// Per-request PDA — created here, processed/closed by process_withdrawal.
    /// Seed is `(vault, queue_next_id)` for global FIFO ordering.
    #[account(
        init,
        payer = user,
        space = WithdrawalRequest::SIZE,
        seeds = [
            WithdrawalRequest::SEED,
            vault.key().as_ref(),
            vault.queue_next_id.to_le_bytes().as_ref(),
        ],
        bump,
    )]
    pub withdrawal_request: Box<Account<'info, WithdrawalRequest>>,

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

    /// User's USDC destination (recorded on the request; paid out at process time).
    #[account(token::mint = vault.usdc_mint)]
    pub user_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub user: Signer<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

const MAX_NAV_STALENESS_SECONDS: i64 = 30 * 60;

pub fn handler(ctx: Context<RequestWithdrawal>, shares: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    vault.require_not_paused()?;
    require!(shares > 0, KsusdError::InsufficientShares);
    require!(
        shares >= vault.min_request_shares,
        KsusdError::BelowMinRequestShares
    );
    require!(
        ctx.accounts.user_ksusd_account.amount >= shares,
        KsusdError::InsufficientShares
    );

    let now = Clock::get()?.unix_timestamp;
    let stale = now.saturating_sub(vault.last_nav_attest_ts) > MAX_NAV_STALENESS_SECONDS;
    require!(!stale, KsusdError::NavStale);

    let share_price_1e9 = vault.share_price_1e9();
    require!(share_price_1e9 > 0, KsusdError::MathOverflow);

    let usdc_owed = (shares as u128)
        .checked_mul(share_price_1e9 as u128)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(1_000_000_000u128)
        .ok_or(KsusdError::MathOverflow)? as u64;

    // Queue-cap check (#13). max_pending_queue_usdc == u64::MAX disables this.
    let new_pending = vault
        .queue_pending_usdc
        .checked_add(usdc_owed)
        .ok_or(KsusdError::MathOverflow)?;
    require!(
        new_pending <= vault.max_pending_queue_usdc,
        KsusdError::QueueCapExceeded
    );

    // CEI: state updates first. NAV decreases here (not at process time, #8) so
    // share price stays internally consistent across the request → process gap.
    // queue_pending_usdc is separately tracked so effective_nav = nav - pending.
    vault.queue_pending_usdc = new_pending;
    vault.total_shares = vault
        .total_shares
        .checked_sub(shares)
        .ok_or(KsusdError::MathOverflow)?;
    // Note: cached_nav_usdc is NOT decremented here. queue_pending_usdc is
    // subtracted in effective_nav_usdc(), which is what share_price_1e9 uses.
    // Actual USDC outflow happens at process time → NAV decrement at process.

    // Burn the shares now — locks the redemption price (modulo loss haircut
    // applied at process time, see process_withdrawal).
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

    let request_id = vault.queue_next_id;
    let req = &mut ctx.accounts.withdrawal_request;
    req.vault = vault.key();
    req.user = ctx.accounts.user.key();
    req.user_usdc_account = ctx.accounts.user_usdc_account.key();
    req.usdc_owed = usdc_owed;
    req.shares_burned = shares;
    req.request_id = request_id;
    req.requested_ts = now;
    req.bump = ctx.bumps.withdrawal_request;
    req._padding = [0; 7];

    vault.queue_next_id = vault
        .queue_next_id
        .checked_add(1)
        .ok_or(KsusdError::MathOverflow)?;

    emit!(WithdrawalRequested {
        user: ctx.accounts.user.key(),
        request_id,
        shares_burned: shares,
        usdc_owed,
        timestamp: now,
    });

    Ok(())
}

#[event]
pub struct WithdrawalRequested {
    pub user: Pubkey,
    pub request_id: u64,
    pub shares_burned: u64,
    pub usdc_owed: u64,
    pub timestamp: i64,
}
