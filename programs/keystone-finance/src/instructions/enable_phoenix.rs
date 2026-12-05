//! One-time admin setup wiring the vault to Phoenix (Ember) for the perp hedge.
//!
//! The vault's Phoenix trader account is registered and capability-enabled
//! OFF-CHAIN via the Rise SDK (register_trader is permissionless; enabling
//! CAN_PLACE_MARKET|DEPOSIT|WITHDRAW needs an Ellipsis builder grant). This
//! instruction pins the resulting accounts into vault state and creates the
//! vault's canonical collateral-token ATA (the Phoenix margin token). After
//! this, `open_position` / `close_position` can hedge on Phoenix.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::Vault;
use crate::utils::phoenix_cpi;

#[derive(Accounts)]
pub struct EnablePhoenix<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// CHECK: the vault's Phoenix cross-margin trader PDA (authority = vault),
    /// registered off-chain. Verified against the derived PDA in the handler.
    pub phoenix_trader: UncheckedAccount<'info>,

    /// CHECK: SOL-PERP orderbook (market) account on Phoenix. Pinned on state.
    pub phoenix_market: UncheckedAccount<'info>,

    /// CHECK: Phoenix's perp asset map for this market. Recorded on state here
    /// so the order path can pin it (PHX2); not derivable from seeds.
    pub perp_asset_map: UncheckedAccount<'info>,

    /// CHECK: Phoenix global configuration — pinned to the known prod address.
    #[account(address = phoenix_cpi::phoenix_global_config() @ KsusdError::InvalidParams)]
    pub phoenix_global_config: UncheckedAccount<'info>,

    /// Ember canonical collateral mint (USDC wraps 1:1 into this for Phoenix).
    pub canonical_mint: Box<Account<'info, Mint>>,

    /// Vault's canonical-token ATA (the Phoenix margin token).
    #[account(
        init,
        payer = admin,
        associated_token::mint = canonical_mint,
        associated_token::authority = vault,
    )]
    pub phoenix_canonical_ata: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub admin: Signer<'info>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn handler(ctx: Context<EnablePhoenix>, perp_asset_id: u64) -> Result<()> {
    let vault_key = ctx.accounts.vault.key();
    require!(
        !ctx.accounts.vault.phoenix_initialized,
        KsusdError::InvalidParams
    );

    // Verify the trader PDA is the canonical cross-margin account for this vault.
    let (expected_trader, _) = phoenix_cpi::trader_pda(&vault_key, 0, 0);
    require!(
        ctx.accounts.phoenix_trader.key() == expected_trader,
        KsusdError::InvalidParams
    );

    let vault = &mut ctx.accounts.vault;
    vault.phoenix_trader = ctx.accounts.phoenix_trader.key();
    vault.phoenix_market = ctx.accounts.phoenix_market.key();
    vault.phoenix_global_config = ctx.accounts.phoenix_global_config.key();
    vault.canonical_mint = ctx.accounts.canonical_mint.key();
    vault.phoenix_canonical_ata = ctx.accounts.phoenix_canonical_ata.key();
    vault.phoenix_perp_asset_id = perp_asset_id;
    vault.phoenix_perp_asset_map = ctx.accounts.perp_asset_map.key();
    vault.phoenix_initialized = true;

    msg!(
        "Phoenix enabled: trader={}, market={}, canonical_ata={}",
        vault.phoenix_trader,
        vault.phoenix_market,
        vault.phoenix_canonical_ata
    );
    emit!(PhoenixEnabled {
        trader: vault.phoenix_trader,
        market: vault.phoenix_market,
        canonical_ata: vault.phoenix_canonical_ata,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct PhoenixEnabled {
    pub trader: Pubkey,
    pub market: Pubkey,
    pub canonical_ata: Pubkey,
    pub timestamp: i64,
}
