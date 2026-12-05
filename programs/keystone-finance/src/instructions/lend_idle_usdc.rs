//! Park idle USDC (vault main ATA) into the configured Kamino USDC reserve.
//!
//! Keeper-gated (uses `vault.authorized_keeper`). Enforces the liquidity buffer
//! target — refuses to lend more than `vault_usdc - liquidity_buffer_target`.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::Vault;
use crate::utils::kamino;

#[derive(Accounts)]
pub struct LendIdleUsdc<'info> {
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

    /// Vault's cToken ATA — receives the cTokens that represent the lent USDC.
    #[account(mut, address = vault.vault_lend_collateral_ata)]
    /// CHECK: vault's destination cToken ATA, validated by Kamino on CPI.
    pub vault_collateral_account: UncheckedAccount<'info>,

    #[account(mut, address = vault.kamino_lend_reserve @ KsusdError::LendingNotEnabled)]
    /// CHECK: Kamino USDC reserve (mut for interest update).
    pub kamino_reserve: UncheckedAccount<'info>,

    /// CHECK: reserve's liquidity mint — must be the vault's USDC mint.
    #[account(address = vault.usdc_mint @ KsusdError::InvalidMint)]
    pub kamino_reserve_liquidity_mint: UncheckedAccount<'info>,

    /// CHECK: lending market.
    pub kamino_lending_market: UncheckedAccount<'info>,
    /// CHECK: lending market authority PDA.
    pub kamino_lending_market_authority: UncheckedAccount<'info>,
    /// CHECK: reserve's liquidity supply fund.
    #[account(mut)]
    pub kamino_reserve_liquidity_supply: UncheckedAccount<'info>,
    /// CHECK: reserve's cToken mint.
    #[account(mut)]
    pub kamino_reserve_collateral_mint: UncheckedAccount<'info>,

    /// CHECK: Kamino program.
    pub kamino_program: UncheckedAccount<'info>,

    /// Permissionless? No — keeper-gated.
    pub keeper: Signer<'info>,

    pub token_program: Program<'info, Token>,
    /// CHECK: instruction sysvar.
    pub instruction_sysvar: UncheckedAccount<'info>,
}

pub fn handler(ctx: Context<LendIdleUsdc>, usdc_amount: u64) -> Result<()> {
    ctx.accounts.vault.require_keeper(&ctx.accounts.keeper.key())?;
    require!(usdc_amount > 0, KsusdError::ZeroDeposit);

    // Buffer check: lending may draw idle down to the INSTANT tranche, not the
    // whole buffer. Lending doesn't remove value from the buffer — it moves it
    // into cTokens that redeem on demand — so only the slice reserved for
    // paying `withdraw_instant` without a Kamino CPI has to stay raw.
    let idle = ctx.accounts.vault_usdc_account.amount;
    let target = ctx.accounts.vault.instant_buffer_target();
    let max_lendable = idle.saturating_sub(target);
    require!(usdc_amount <= max_lendable, KsusdError::LendingBreachesBuffer);

    let bump = ctx.accounts.vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[bump]]];

    kamino::deposit_reserve_liquidity(
        &ctx.accounts.kamino_program.to_account_info(),
        &ctx.accounts.vault.to_account_info(),
        &ctx.accounts.kamino_reserve.to_account_info(),
        &ctx.accounts.kamino_lending_market.to_account_info(),
        &ctx.accounts.kamino_lending_market_authority.to_account_info(),
        &ctx.accounts.kamino_reserve_liquidity_mint.to_account_info(),
        &ctx.accounts.kamino_reserve_liquidity_supply.to_account_info(),
        &ctx.accounts.kamino_reserve_collateral_mint.to_account_info(),
        &ctx.accounts.vault_usdc_account.to_account_info(),
        &ctx.accounts.vault_collateral_account.to_account_info(),
        // legacy-SPL reserve: collateral & liquidity token programs are both SPL Token
        &ctx.accounts.token_program.to_account_info(),
        &ctx.accounts.token_program.to_account_info(),
        &ctx.accounts.instruction_sysvar.to_account_info(),
        usdc_amount,
        signer_seeds,
    )?;

    let vault = &mut ctx.accounts.vault;
    vault.usdc_lent_kamino = vault
        .usdc_lent_kamino
        .checked_add(usdc_amount)
        .ok_or(KsusdError::MathOverflow)?;

    msg!(
        "lend_idle_usdc: {} parked at Kamino; new_cost_basis={}",
        usdc_amount,
        vault.usdc_lent_kamino
    );
    emit!(IdleLent {
        usdc_amount,
        new_cost_basis: vault.usdc_lent_kamino,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct IdleLent {
    pub usdc_amount: u64,
    pub new_cost_basis: u64,
    pub timestamp: i64,
}
