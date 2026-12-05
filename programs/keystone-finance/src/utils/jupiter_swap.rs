//! Jupiter V6 swap CPI helper.
//!
//! Pattern: the keeper bot fetches a route from Jupiter's quote API off-chain,
//! then passes the serialized swap instruction data + accounts to the program.
//! The program invokes Jupiter V6 via CPI as the fund PDA.
//!
//! Jupiter V6 program: JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4
//!
//! For ksUSD we use Jupiter for:
//! - USDC → jitoSOL (open normal basis)
//! - jitoSOL → USDC (close normal basis)

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};

use crate::errors::KsusdError;

pub fn jupiter_v6_program_id() -> Pubkey {
    Pubkey::try_from("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4")
        .expect("Invalid Jupiter V6 program ID")
}

/// Invoke a Jupiter V6 swap via CPI as the fund PDA.
///
/// The caller passes the full serialized instruction data (already-built by
/// the Jupiter SDK off-chain) and the remaining accounts that the chosen route
/// requires. We perform minimal validation (program id) and let Jupiter do the
/// rest.
///
/// # Arguments
/// - `jupiter_program`: Jupiter V6 program account (must equal jupiter_v6_program_id)
/// - `swap_data`: pre-built instruction data from Jupiter SDK (includes
///   discriminator + route_plan + amount_in + minimum_amount_out etc.)
/// - `remaining_accounts`: all accounts Jupiter needs for the chosen route
///   (token program, source/destination ATAs, AMM accounts, etc.)
/// - `fund_authority_seeds`: PDA seeds for the vault to sign as authority
///
/// # Slippage protection
/// The keeper bot is responsible for setting `minimum_amount_out` in the
/// swap_data such that Jupiter aborts if slippage exceeds the vault's
/// `max_swap_slippage_bps` parameter. We rely on Jupiter's internal slippage
/// check rather than re-validating on-chain.
pub fn route_swap<'info>(
    jupiter_program: &AccountInfo<'info>,
    swap_data: Vec<u8>,
    remaining_accounts: &[AccountInfo<'info>],
    fund_authority: &Pubkey,
    fund_authority_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(
        *jupiter_program.key == jupiter_v6_program_id(),
        KsusdError::JupiterSwapFailed
    );
    require!(!swap_data.is_empty(), KsusdError::JupiterSwapFailed);

    // Build the instruction. Metas come from remaining_accounts, preserving each
    // account's writability.
    //
    // The signer flag needs care. Jupiter requires the swap's user authority to
    // sign, and that user is the vault PDA. But a PDA can never be a signer on
    // the OUTER transaction — nothing holds its key — so it arrives here with
    // `is_signer == false`. Copying that flag verbatim produced a meta with no
    // signer, and `invoke_signed` does not elevate an account the meta says is
    // not signing, so every route died with:
    //
    //   Cross-program invocation with unauthorized signer or writable account
    //
    // Mark the vault's own meta as a signer; `invoke_signed` then satisfies it
    // from `fund_authority_seeds`. Nothing else is elevated, so a keeper cannot
    // smuggle in an extra signer by flagging accounts in remaining_accounts.
    let accounts: Vec<AccountMeta> = remaining_accounts
        .iter()
        .map(|acc| AccountMeta {
            pubkey: *acc.key,
            is_signer: acc.is_signer || acc.key == fund_authority,
            is_writable: acc.is_writable,
        })
        .collect();

    let ix = Instruction {
        program_id: *jupiter_program.key,
        accounts,
        data: swap_data,
    };

    let mut account_infos: Vec<AccountInfo<'info>> = remaining_accounts.to_vec();
    account_infos.push(jupiter_program.clone());

    invoke_signed(&ix, &account_infos, fund_authority_seeds)
        .map_err(|_| KsusdError::JupiterSwapFailed)?;

    msg!("Jupiter V6 swap executed");
    Ok(())
}

/// Validate that the swap produced at least `min_received` of the destination
/// token. Call this AFTER `route_swap` with the destination token account info.
///
/// The keeper builds the Jupiter swap with a minimum_out parameter, but this
/// gives the vault an additional on-chain safety check.
pub fn require_min_received(
    destination_balance_before: u64,
    destination_balance_after: u64,
    min_received: u64,
) -> Result<()> {
    let received = destination_balance_after.saturating_sub(destination_balance_before);
    require!(received >= min_received, KsusdError::SlippageExceeded);
    Ok(())
}
