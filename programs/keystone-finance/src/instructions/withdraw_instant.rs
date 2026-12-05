use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::errors::KsusdError;
use crate::state::{perp_equity_usdc, PositionMode, Vault};
use crate::utils::{oracle, phoenix_cpi};

/// Instant withdrawal — burns ksUSD shares and pays USDC out of the vault's
/// idle balance. Fails (with `InsufficientLiquidityBuffer`) if the vault
/// doesn't have enough idle USDC; in that case the user should call
/// `request_withdrawal` instead.
#[derive(Accounts)]
pub struct WithdrawInstant<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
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

    // ─── Perp mark (dereferenced in Normal mode only) ────────────────────────
    // Redemption prices off the same on-chain mark that minting does. Asymmetry
    // here would be worse than having neither: if deposits used a fresher NAV
    // than withdrawals, the gap between the two would be free money for whoever
    // noticed first.
    /// CHECK: the vault's Phoenix trader — pinned via vault state.
    #[account(address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: Pyth SOL/USD — pinned via vault state. Marks the perp leg.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,

    pub user: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

const MAX_NAV_STALENESS_SECONDS: i64 = 30 * 60;
/// While paused, instant redemptions stay open (whitepaper promise) but demand a
/// much fresher NAV, so a paused vault can't pay out at a stale pre-shock mark.
const PAUSED_NAV_STALENESS_SECONDS: i64 = 5 * 60;

pub fn handler(ctx: Context<WithdrawInstant>, shares: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    // P5: instant withdrawals stay open while paused (matches docs promise).
    // BUT block WindDown — shareholders must use `claim_wind_down` after that,
    // which pays pro-rata from a snapshot NAV instead of a price-at-burn quote.
    require!(
        vault.position_mode != PositionMode::WindDown,
        KsusdError::WindDownActive
    );
    require!(shares > 0, KsusdError::InsufficientShares);
    require!(
        ctx.accounts.user_ksusd_account.amount >= shares,
        KsusdError::InsufficientShares
    );

    // M1: buffer redemptions stay open while paused, but under a tighter NAV
    // freshness bound. A depeg auto-pause (settle) doesn't refresh NAV, so this
    // forces the keeper to re-attest the true post-shock mark before anyone can
    // exit instantly — defeating the stale-price drain without closing the buffer.
    let now = Clock::get()?.unix_timestamp;
    let staleness_bound = if vault.paused {
        PAUSED_NAV_STALENESS_SECONDS
    } else {
        MAX_NAV_STALENESS_SECONDS
    };
    let stale = now.saturating_sub(vault.last_nav_attest_ts) > staleness_bound;
    require!(!stale, KsusdError::NavStale);

    // Mark the perp leg from chain state before pricing — the same correction
    // `deposit` applies, for the same reason and by the same arithmetic. Both
    // sides of the mint/redeem pair must use it or the difference is arbitrage.
    if vault.position_mode == PositionMode::Normal {
        let sol_px = oracle::read_sol_usd_1e8(&ctx.accounts.sol_oracle.to_account_info())?;
        let (base_lots, quote_entry, collateral) = {
            let trader_data = ctx.accounts.phoenix_trader.try_borrow_data()?;
            let (l, q) = phoenix_cpi::read_trader_position(&trader_data, vault.phoenix_perp_asset_id);
            (l, q, phoenix_cpi::read_trader_quote_collateral(&trader_data))
        };
        let equity = perp_equity_usdc(
            collateral,
            quote_entry,
            base_lots,
            vault.perp_base_lot_lamports,
            sol_px,
        );
        let correction = equity - vault.usdc_margin_posted as i128;
        vault.cached_nav_usdc = if correction >= 0 {
            vault.cached_nav_usdc.saturating_add(correction.min(u64::MAX as i128) as u64)
        } else {
            vault.cached_nav_usdc.saturating_sub((-correction).min(u64::MAX as i128) as u64)
        };
        vault.usdc_margin_posted = equity.max(0).min(u64::MAX as i128) as u64;
    }

    let share_price_1e9 = vault.share_price_1e9();
    require!(share_price_1e9 > 0, KsusdError::MathOverflow);

    let usdc_owed = (shares as u128)
        .checked_mul(share_price_1e9 as u128)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(1_000_000_000u128)
        .ok_or(KsusdError::MathOverflow)? as u64;

    require!(
        ctx.accounts.vault_usdc_account.amount >= usdc_owed,
        KsusdError::InsufficientLiquidityBuffer
    );

    // CEI: state updates first. checked_sub so a NAV-going-negative is loud,
    // not silently saturated to zero (#50).
    vault.total_shares = vault
        .total_shares
        .checked_sub(shares)
        .ok_or(KsusdError::MathOverflow)?;
    vault.cached_nav_usdc = vault
        .cached_nav_usdc
        .checked_sub(usdc_owed)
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

    emit!(WithdrawEvent {
        user: ctx.accounts.user.key(),
        shares_burned: shares,
        usdc_paid: usdc_owed,
        share_price_1e9,
        new_total_shares: vault.total_shares,
        was_queued: false,
        timestamp: Clock::get()?.unix_timestamp,
    });

    Ok(())
}

#[event]
pub struct WithdrawEvent {
    pub user: Pubkey,
    pub shares_burned: u64,
    pub usdc_paid: u64,
    pub share_price_1e9: u64,
    pub new_total_shares: u64,
    pub was_queued: bool,
    pub timestamp: i64,
}
