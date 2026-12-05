use anchor_lang::prelude::*;

use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};

use crate::errors::KsusdError;

/// Balance of an SPL token account, read straight off its data.
///
/// The collateral accounts are `UncheckedAccount` at the call sites, so there is
/// no typed `.reload()` to lean on — and this is read AFTER the redeem CPI, so
/// it has to see post-CPI state. Account data is shared memory across a CPI, so
/// the raw bytes are already current; it is the deserialized copy behind a typed
/// account that would be stale. Amount is at offset 64 of the 165-byte layout
/// (mint 32 + owner 32).
pub fn spl_token_amount(acct: &AccountInfo) -> Result<u64> {
    let data = acct.data.borrow();
    require!(data.len() >= 72, KsusdError::InvalidParams);
    Ok(u64::from_le_bytes(
        data[64..72]
            .try_into()
            .map_err(|_| KsusdError::InvalidParams)?,
    ))
}

/// Kamino KLend Program ID (mainnet)
pub fn kamino_program_id() -> Pubkey {
    Pubkey::try_from("KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD")
        .expect("Invalid Kamino program ID")
}

/// Kamino KLend instruction discriminators
/// (first 8 bytes of SHA256("global:<instruction_name>"))
pub mod kamino_ix {
    /// Plain deposit-into-reserve-liquidity (no obligation involved).
    /// Used by `lend_idle_usdc` to park idle USDC for yield.
    pub const DEPOSIT_RESERVE_LIQUIDITY: [u8; 8] = [169, 201, 30, 126, 6, 205, 102, 68];
    /// Plain redeem-reserve-collateral (no obligation involved).
    /// Used by `unlend_usdc` to pull USDC back from the lending venue.
    pub const REDEEM_RESERVE_COLLATERAL: [u8; 8] = [234, 117, 181, 125, 185, 142, 220, 29];
}
/// Plain `deposit_reserve_liquidity` — deposits underlying liquidity into the
/// reserve and mints cTokens to the user's cToken ATA. No obligation involved.
/// Used by `lend_idle_usdc` to park idle USDC for yield.
///
/// Account order (current Kamino KLend IDL — `deposit_reserve_liquidity`):
///   0: owner                       (signer)
///   1: reserve                     (mut)
///   2: lending_market              (readonly)
///   3: lending_market_authority    (readonly)
///   4: reserve_liquidity_mint      (readonly) — the underlying mint (USDC)
///   5: reserve_liquidity_supply    (mut)
///   6: reserve_collateral_mint     (mut)
///   7: user_source_liquidity       (mut)
///   8: user_destination_collateral (mut)
///   9: collateral_token_program    (readonly)
///  10: liquidity_token_program     (readonly)
///  11: instruction_sysvar          (readonly)
///
/// For a legacy-SPL reserve (USDC), the collateral and liquidity token programs
/// are both the SPL Token program — pass the same account for both.
#[allow(clippy::too_many_arguments)]
pub fn deposit_reserve_liquidity<'info>(
    kamino_program: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    reserve: &AccountInfo<'info>,
    lending_market: &AccountInfo<'info>,
    lending_market_authority: &AccountInfo<'info>,
    reserve_liquidity_mint: &AccountInfo<'info>,
    reserve_liquidity_supply: &AccountInfo<'info>,
    reserve_collateral_mint: &AccountInfo<'info>,
    user_source_liquidity: &AccountInfo<'info>,
    user_destination_collateral: &AccountInfo<'info>,
    collateral_token_program: &AccountInfo<'info>,
    liquidity_token_program: &AccountInfo<'info>,
    instruction_sysvar: &AccountInfo<'info>,
    liquidity_amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(
        *kamino_program.key == kamino_program_id(),
        KsusdError::KaminoCpiFailed
    );
    require!(liquidity_amount > 0, KsusdError::KaminoCpiFailed);

    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&kamino_ix::DEPOSIT_RESERVE_LIQUIDITY);
    data.extend_from_slice(&liquidity_amount.to_le_bytes());

    let accounts = vec![
        AccountMeta::new_readonly(*owner.key, true),
        AccountMeta::new(*reserve.key, false),
        AccountMeta::new_readonly(*lending_market.key, false),
        AccountMeta::new_readonly(*lending_market_authority.key, false),
        AccountMeta::new_readonly(*reserve_liquidity_mint.key, false),
        AccountMeta::new(*reserve_liquidity_supply.key, false),
        AccountMeta::new(*reserve_collateral_mint.key, false),
        AccountMeta::new(*user_source_liquidity.key, false),
        AccountMeta::new(*user_destination_collateral.key, false),
        AccountMeta::new_readonly(*collateral_token_program.key, false),
        AccountMeta::new_readonly(*liquidity_token_program.key, false),
        AccountMeta::new_readonly(*instruction_sysvar.key, false),
    ];

    let ix = Instruction {
        program_id: *kamino_program.key,
        accounts,
        data,
    };

    invoke_signed(
        &ix,
        &[
            owner.clone(),
            reserve.clone(),
            lending_market.clone(),
            lending_market_authority.clone(),
            reserve_liquidity_mint.clone(),
            reserve_liquidity_supply.clone(),
            reserve_collateral_mint.clone(),
            user_source_liquidity.clone(),
            user_destination_collateral.clone(),
            collateral_token_program.clone(),
            liquidity_token_program.clone(),
            instruction_sysvar.clone(),
            kamino_program.clone(),
        ],
        signer_seeds,
    )
    .map_err(|_| KsusdError::KaminoCpiFailed)?;

    msg!("deposit_reserve_liquidity: {} liquidity", liquidity_amount);
    Ok(())
}

/// Plain `redeem_reserve_collateral` — burns cTokens, returns underlying
/// liquidity. Inverse of `deposit_reserve_liquidity`.
///
/// Account order (current Kamino KLend IDL — `redeem_reserve_collateral`):
///   0: owner                       (signer)
///   1: lending_market              (readonly)
///   2: reserve                     (mut)
///   3: lending_market_authority    (readonly)
///   4: reserve_liquidity_mint      (readonly) — the underlying mint (USDC)
///   5: reserve_collateral_mint     (mut)
///   6: reserve_liquidity_supply    (mut)
///   7: user_source_collateral      (mut)
///   8: user_destination_liquidity  (mut)
///   9: collateral_token_program    (readonly)
///  10: liquidity_token_program     (readonly)
///  11: instruction_sysvar          (readonly)
///
/// For a legacy-SPL reserve (USDC) both token programs are SPL Token — pass the
/// same account for both.
#[allow(clippy::too_many_arguments)]
pub fn redeem_reserve_collateral<'info>(
    kamino_program: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    reserve: &AccountInfo<'info>,
    lending_market: &AccountInfo<'info>,
    lending_market_authority: &AccountInfo<'info>,
    reserve_liquidity_mint: &AccountInfo<'info>,
    reserve_collateral_mint: &AccountInfo<'info>,
    reserve_liquidity_supply: &AccountInfo<'info>,
    user_source_collateral: &AccountInfo<'info>,
    user_destination_liquidity: &AccountInfo<'info>,
    collateral_token_program: &AccountInfo<'info>,
    liquidity_token_program: &AccountInfo<'info>,
    instruction_sysvar: &AccountInfo<'info>,
    collateral_amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(
        *kamino_program.key == kamino_program_id(),
        KsusdError::KaminoCpiFailed
    );
    require!(collateral_amount > 0, KsusdError::KaminoCpiFailed);

    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&kamino_ix::REDEEM_RESERVE_COLLATERAL);
    data.extend_from_slice(&collateral_amount.to_le_bytes());

    let accounts = vec![
        AccountMeta::new_readonly(*owner.key, true),
        AccountMeta::new_readonly(*lending_market.key, false),
        AccountMeta::new(*reserve.key, false),
        AccountMeta::new_readonly(*lending_market_authority.key, false),
        AccountMeta::new_readonly(*reserve_liquidity_mint.key, false),
        AccountMeta::new(*reserve_collateral_mint.key, false),
        AccountMeta::new(*reserve_liquidity_supply.key, false),
        AccountMeta::new(*user_source_collateral.key, false),
        AccountMeta::new(*user_destination_liquidity.key, false),
        AccountMeta::new_readonly(*collateral_token_program.key, false),
        AccountMeta::new_readonly(*liquidity_token_program.key, false),
        AccountMeta::new_readonly(*instruction_sysvar.key, false),
    ];

    let ix = Instruction {
        program_id: *kamino_program.key,
        accounts,
        data,
    };

    invoke_signed(
        &ix,
        &[
            owner.clone(),
            lending_market.clone(),
            reserve.clone(),
            lending_market_authority.clone(),
            reserve_liquidity_mint.clone(),
            reserve_collateral_mint.clone(),
            reserve_liquidity_supply.clone(),
            user_source_collateral.clone(),
            user_destination_liquidity.clone(),
            collateral_token_program.clone(),
            liquidity_token_program.clone(),
            instruction_sysvar.clone(),
            kamino_program.clone(),
        ],
        signer_seeds,
    )
    .map_err(|_| KsusdError::KaminoCpiFailed)?;

    msg!("redeem_reserve_collateral: {} cTokens", collateral_amount);
    Ok(())
}