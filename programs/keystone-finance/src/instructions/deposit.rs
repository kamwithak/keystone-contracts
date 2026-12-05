use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount, Transfer};

use crate::errors::KsusdError;
use crate::state::{perp_equity_usdc, PositionMode, Vault};
use crate::utils::{oracle, phoenix_cpi};

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = vault.position_mode != PositionMode::WindDown @ KsusdError::WindDownActive,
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
        token::mint = vault.usdc_mint,
    )]
    pub user_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = vault.ksusd_mint,
    )]
    pub user_ksusd_account: Box<Account<'info, TokenAccount>>,

    // ─── Perp mark (dereferenced in Normal mode only) ────────────────────────
    // Read-only, carried on the hottest instruction in the program so the share
    // price a depositor pays is computed from chain state rather than from a
    // keeper's assertion.
    //
    // In Idle they are pinned but untouched: `settle` already computes NAV fully
    // on-chain there, and making minting depend on a Phoenix account in a mode
    // that has no position would let a venue problem brick deposits.
    /// CHECK: the vault's Phoenix trader — pinned via vault state.
    #[account(address = vault.phoenix_trader @ KsusdError::InvalidParams)]
    pub phoenix_trader: UncheckedAccount<'info>,
    /// CHECK: Pyth SOL/USD — pinned via vault state. Marks the perp leg.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,

    pub user: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

/// Max age (seconds) for `last_nav_attest_ts` before deposits are blocked.
/// Without a fresh NAV, share price is stale and depositors get mispriced.
const MAX_NAV_STALENESS_SECONDS: i64 = 30 * 60; // 30 min

pub fn handler(ctx: Context<Deposit>, usdc_amount: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    vault.require_not_paused()?;
    require!(usdc_amount > 0, KsusdError::ZeroDeposit);
    require!(
        ctx.accounts.vault_usdc_account.key() != ctx.accounts.user_usdc_account.key(),
        KsusdError::InvalidParams
    );

    // Bootstrap exploit guard (#11/#12): if no shares exist yet, the vault's
    // USDC ATA must also be empty. Otherwise the first depositor gets a
    // windfall (or a malicious pre-funder griefs subsequent depositors).
    if vault.total_shares == 0 {
        require!(
            ctx.accounts.vault_usdc_account.amount == 0
                && vault.cached_nav_usdc == 0,
            KsusdError::BootstrapResidualUsdc
        );
    } else {
        // Established vault: require fresh NAV attestation so share price
        // is accurate. (#5, #6) Bootstrap case skips this since NAV == 0.
        let now = Clock::get()?.unix_timestamp;
        let stale = now.saturating_sub(vault.last_nav_attest_ts) > MAX_NAV_STALENESS_SECONDS;
        require!(!stale, KsusdError::NavStale);
    }

    // Deposit cap. 0 = paused, u64::MAX = uncapped, anything else = hard cap.
    require!(vault.deposit_cap_usdc > 0, KsusdError::DepositCapExceeded);
    if vault.deposit_cap_usdc < u64::MAX {
        let new_nav = vault.cached_nav_usdc.saturating_add(usdc_amount);
        require!(
            new_nav <= vault.deposit_cap_usdc,
            KsusdError::DepositCapExceeded
        );
    }

    // ── Mark the perp leg on-chain ───────────────────────────────────────────
    //
    // While a position is open, `cached_nav_usdc` is whatever the keeper last
    // attested — accepted inside a +/-50% band. That band is wide enough to
    // misprice a deposit badly, and the depositor has no way to check it. So
    // recompute the position-side value here, from the venue's own account and
    // the SOL oracle, and fold the difference in before pricing shares.
    //
    // The parked terms (idle, reserve, lent) are NOT recomputed: `settle` owns
    // them and they need Kamino accounts this instruction deliberately does not
    // carry. What is corrected is the part the keeper was trusted for.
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
        // The gap between what the venue is actually worth and what the vault has
        // booked for it. Folded into NAV so the share price reflects the real
        // position, then re-booked so the next deposit cannot apply it twice.
        let correction = equity - vault.usdc_margin_posted as i128;
        vault.cached_nav_usdc = if correction >= 0 {
            vault.cached_nav_usdc.saturating_add(correction.min(u64::MAX as i128) as u64)
        } else {
            vault.cached_nav_usdc.saturating_sub((-correction).min(u64::MAX as i128) as u64)
        };
        vault.usdc_margin_posted = equity.max(0).min(u64::MAX as i128) as u64;
    }

    // ── Mint rate limit ──────────────────────────────────────────────────────
    //
    // `deposit_cap_usdc` is a STOCK cap — how big the vault may get. This is a
    // FLOW cap — how fast. They answer different questions, and a vault that
    // fills its cap in a single block has had no chance to prove the machinery
    // works before it is carrying the money. `0` on either field disables it.
    if vault.mint_window_seconds > 0 && vault.mint_limit_per_window_usdc > 0 {
        let now = Clock::get()?.unix_timestamp;
        let elapsed = now.saturating_sub(vault.mint_window_start_ts);
        // `elapsed < 0` means the clock went backwards; opening a fresh window is
        // the conservative reading, since the alternative is honouring a window
        // that may never expire.
        if elapsed >= vault.mint_window_seconds as i64 || elapsed < 0 {
            vault.mint_window_start_ts = now;
            vault.minted_in_window_usdc = 0;
        }
        let minted = vault.minted_in_window_usdc.saturating_add(usdc_amount);
        require!(
            minted <= vault.mint_limit_per_window_usdc,
            KsusdError::MintRateLimited
        );
        vault.minted_in_window_usdc = minted;
    }

    // Crystallize performance fees up to the current gross price BEFORE minting.
    // This advances the HWM to now, so the shares we are about to mint only ever
    // accrue fees on gains from this entry price up — never on appreciation that
    // happened before this depositor arrived (audit finding F3).
    vault.accrue_perf_fees(Clock::get()?.unix_timestamp);

    let share_price_1e9 = vault.share_price_1e9();
    require!(share_price_1e9 > 0, KsusdError::MathOverflow);

    // shares (6-dec ksUSD base) = usdc (6-dec) × 1e9 / share_price_1e9.
    // Inverse of the withdraw path in withdraw_instant / request_withdrawal /
    // process_withdrawal, which all do `usdc = shares × price / 1e9`.
    let shares_u128 = (usdc_amount as u128)
        .checked_mul(1_000_000_000u128)
        .ok_or(KsusdError::MathOverflow)?
        .checked_div(share_price_1e9 as u128)
        .ok_or(KsusdError::MathOverflow)?;
    require!(shares_u128 <= u64::MAX as u128, KsusdError::MathOverflow);
    let shares = shares_u128 as u64;
    require!(shares > 0, KsusdError::MathOverflow);

    // CEI: state mutations first, then external calls.
    vault.total_shares = vault
        .total_shares
        .checked_add(shares)
        .ok_or(KsusdError::MathOverflow)?;
    vault.cached_nav_usdc = vault
        .cached_nav_usdc
        .checked_add(usdc_amount)
        .ok_or(KsusdError::MathOverflow)?;

    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.user_usdc_account.to_account_info(),
                to: ctx.accounts.vault_usdc_account.to_account_info(),
                authority: ctx.accounts.user.to_account_info(),
            },
        ),
        usdc_amount,
    )?;

    let bump = vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[bump]]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            MintTo {
                mint: ctx.accounts.ksusd_mint.to_account_info(),
                to: ctx.accounts.user_ksusd_account.to_account_info(),
                authority: vault.to_account_info(),
            },
            signer_seeds,
        ),
        shares,
    )?;

    emit!(DepositEvent {
        user: ctx.accounts.user.key(),
        usdc_amount,
        shares_minted: shares,
        share_price_1e9,
        new_total_shares: vault.total_shares,
        timestamp: Clock::get()?.unix_timestamp,
    });

    Ok(())
}

#[event]
pub struct DepositEvent {
    pub user: Pubkey,
    pub usdc_amount: u64,
    pub shares_minted: u64,
    pub share_price_1e9: u64,
    pub new_total_shares: u64,
    pub timestamp: i64,
}
