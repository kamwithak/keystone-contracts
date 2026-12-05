//! Pull USDC back from the Kamino lending venue into the vault's main USDC ATA.
//! Keeper-gated (B3 fix) — permissionless cranks would let anyone force
//! redemption-rounding losses on the vault for no useful reason.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::Vault;
use crate::utils::kamino;

#[derive(Accounts)]
pub struct UnlendUsdc<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        constraint = vault.kamino_lending_initialized @ KsusdError::LendingNotEnabled,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    /// CHECK: vault's cToken ATA (source).
    #[account(mut, address = vault.vault_lend_collateral_ata)]
    pub vault_collateral_account: UncheckedAccount<'info>,

    #[account(mut, address = vault.kamino_lend_reserve @ KsusdError::LendingNotEnabled)]
    /// CHECK: Kamino USDC reserve.
    pub kamino_reserve: UncheckedAccount<'info>,

    /// CHECK: reserve's liquidity mint — must be the vault's USDC mint.
    #[account(address = vault.usdc_mint @ KsusdError::InvalidMint)]
    pub kamino_reserve_liquidity_mint: UncheckedAccount<'info>,

    /// CHECK: lending market.
    pub kamino_lending_market: UncheckedAccount<'info>,
    /// CHECK: lending market authority.
    pub kamino_lending_market_authority: UncheckedAccount<'info>,
    /// CHECK: reserve cToken mint.
    #[account(mut)]
    pub kamino_reserve_collateral_mint: UncheckedAccount<'info>,
    /// CHECK: reserve liquidity supply.
    #[account(mut)]
    pub kamino_reserve_liquidity_supply: UncheckedAccount<'info>,

    /// CHECK: Kamino program.
    pub kamino_program: UncheckedAccount<'info>,

    /// Keeper-gated (B3). Permissionless was a grief vector.
    pub keeper: Signer<'info>,

    pub token_program: Program<'info, Token>,
    /// CHECK: instruction sysvar.
    pub instruction_sysvar: UncheckedAccount<'info>,
}

pub fn handler(ctx: Context<UnlendUsdc>, collateral_amount: u64) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(collateral_amount > 0, KsusdError::ZeroDeposit);

    let bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[bump]]];

    let usdc_before = ctx.accounts.vault_usdc_account.amount;

    kamino::redeem_reserve_collateral(
        &ctx.accounts.kamino_program.to_account_info(),
        &ctx.accounts.vault.to_account_info(),
        &ctx.accounts.kamino_reserve.to_account_info(),
        &ctx.accounts.kamino_lending_market.to_account_info(),
        &ctx.accounts.kamino_lending_market_authority.to_account_info(),
        &ctx.accounts.kamino_reserve_liquidity_mint.to_account_info(),
        &ctx.accounts.kamino_reserve_collateral_mint.to_account_info(),
        &ctx.accounts.kamino_reserve_liquidity_supply.to_account_info(),
        &ctx.accounts.vault_collateral_account.to_account_info(),
        &ctx.accounts.vault_usdc_account.to_account_info(),
        &ctx.accounts.token_program.to_account_info(),
        &ctx.accounts.token_program.to_account_info(),
        &ctx.accounts.instruction_sysvar.to_account_info(),
        collateral_amount,
        signer_seeds,
    )?;

    ctx.accounts.vault_usdc_account.reload()?;
    let usdc_received = ctx
        .accounts
        .vault_usdc_account
        .amount
        .saturating_sub(usdc_before);

    let vault = &mut ctx.accounts.vault;
    let basis_burn = usdc_received.min(vault.usdc_lent_kamino);
    vault.usdc_lent_kamino = vault.usdc_lent_kamino.saturating_sub(basis_burn);

    // Kamino's redeem rounds DOWN, so a full redemption can return a unit less
    // USDC than the basis it was built from. Measured on a fork: lend 50,
    // redeem every cToken, basis left at 1. That residual can never be cleared
    // — `unlend` requires `collateral_amount > 0` and there is no collateral —
    // so it overstates NAV forever and makes `init_wind_down` refuse for good.
    // No cTokens means no position; say so rather than carrying dust.
    if crate::utils::kamino::spl_token_amount(
        &ctx.accounts.vault_collateral_account.to_account_info(),
    )? == 0
    {
        vault.usdc_lent_kamino = 0;
    }

    msg!(
        "unlend_usdc: burned {} cTokens, received {} USDC, new_cost_basis={}",
        collateral_amount,
        usdc_received,
        vault.usdc_lent_kamino
    );
    emit!(IdleUnlent {
        collateral_burned: collateral_amount,
        usdc_received,
        new_cost_basis: vault.usdc_lent_kamino,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct IdleUnlent {
    pub collateral_burned: u64,
    pub usdc_received: u64,
    pub new_cost_basis: u64,
    pub timestamp: i64,
}
