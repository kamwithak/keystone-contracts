//! Phoenix Perpetuals (Ellipsis "Rise") CPI helpers.
//!
//! Hand-rolled CPI (Instruction + invoke_signed), matching the pattern in
//! hand-rolled, so we don't pull the Pinocchio/`no_std` `phoenix_rise` crate
//! into the Anchor program. Account orders and discriminants are reproduced from
//! the Ellipsis-Labs/rise-public integration map.
//!
//! The Phoenix stack is four programs:
//!   - Phoenix (perps core): trader accounts, orders, DepositFunds/WithdrawFunds
//!   - Ember: USDC <-> canonical-collateral-token converter (deposit/withdraw)
//!   - Hawkeye: read-only margin/position views (return-data)
//!   - Flight: builder-fee proxy (unused)
//!
//! Margin flow (USDC-only; jitoSOL is NEVER posted to Phoenix):
//!   deposit  = Ember `deposit` (USDC -> canonical) then Phoenix `DepositFunds`
//!   short    = Phoenix `PlaceMarketOrder` Side::Ask (IOC)
//!   close    = Phoenix `PlaceMarketOrder` Side::Bid + ReduceOnly
//!   withdraw = Phoenix `WithdrawFunds` then Ember `withdraw`
//!
//! Nearly every Phoenix ix also takes the variable-length "arena" slices
//! (`global_trader_index[]` + `active_trader_buffer[]`) as trailing accounts;
//! callers pass them via `arenas`.
//!
//! NOTE: Trading capabilities (CAN_PLACE_MARKET|DEPOSIT|WITHDRAW) require a
//! permission granted by Ellipsis's risk_authority (SetTraderCapabilitiesDelegated).
//! A freshly RegisterTrader'd PDA can hold funds but cannot trade until enabled.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::errors::KsusdError;

// ============================================================================
// Program IDs & fixed addresses (mainnet / prod)
// ============================================================================

pub fn phoenix_program_id() -> Pubkey {
    Pubkey::try_from("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih").expect("phoenix id")
}
pub fn ember_program_id() -> Pubkey {
    Pubkey::try_from("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy").expect("ember id")
}
pub fn hawkeye_program_id() -> Pubkey {
    Pubkey::try_from("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj").expect("hawkeye id")
}
pub fn phoenix_log_authority() -> Pubkey {
    Pubkey::try_from("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS").expect("log auth")
}
pub fn phoenix_global_config() -> Pubkey {
    Pubkey::try_from("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ").expect("global cfg")
}

// ============================================================================
// Instruction discriminants — sha256("global:<name>")[..8]
// ============================================================================

pub mod ix_disc {
    // register_trader + set_trader_capabilities_delegated are onboarding-only and
    // run off-chain via the Rise SDK, so their discriminants live there, not here.
    /// sha256("global:place_market_order")[..8]
    pub const PLACE_MARKET_ORDER: [u8; 8] = [90, 118, 192, 252, 192, 99, 39, 145];
    /// sha256("global:deposit_funds")[..8]  (Phoenix)
    pub const DEPOSIT_FUNDS: [u8; 8] = [202, 39, 52, 211, 53, 20, 250, 88];
    /// sha256("global:withdraw_funds")[..8] (Phoenix)
    pub const WITHDRAW_FUNDS: [u8; 8] = [241, 36, 29, 111, 208, 31, 104, 217];
    /// sha256("global:deposit")[..8]  (Ember)
    pub const EMBER_DEPOSIT: [u8; 8] = [242, 35, 198, 137, 82, 225, 242, 182];
    /// sha256("global:withdraw")[..8] (Ember)
    pub const EMBER_WITHDRAW: [u8; 8] = [183, 18, 70, 156, 148, 109, 161, 34];
}

// ============================================================================
// PDA derivations
// ============================================================================

/// Cross-margin trader PDA: seeds ["trader", authority, [pda_index, subaccount]].
/// Cross-margin uses pda_index = 0, subaccount = 0.
pub fn trader_pda(authority: &Pubkey, pda_index: u8, subaccount: u8) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"trader", authority.as_ref(), &[pda_index, subaccount]],
        &phoenix_program_id(),
    )
}

/// Ember state PDA: seeds [phoenix_program_id, "state"] under Ember.
pub fn ember_state_pda() -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[phoenix_program_id().as_ref(), b"state"],
        &ember_program_id(),
    )
}

/// Ember vault PDA: seeds [phoenix_program_id, "vault"] under Ember.
pub fn ember_vault_pda() -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[phoenix_program_id().as_ref(), b"vault"],
        &ember_program_id(),
    )
}

/// Phoenix global vault (per mint): seeds ["vault", mint] under Phoenix.
pub fn global_vault_pda(mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"vault", mint.as_ref()], &phoenix_program_id())
}

/// Spline collection (per market): seeds ["spline", market] under Phoenix.
pub fn spline_pda(market: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"spline", market.as_ref()], &phoenix_program_id())
}

/// Pin the ancillary Phoenix/Ember accounts that the instruction structs pass as
/// bare `UncheckedAccount`s (audit finding F7). Without this, fund-custody safety
/// rests entirely on Phoenix/Ember re-deriving their own PDAs — verify here
/// instead, especially since `emergency_close` is permissionless. Each account is
/// re-derived from its known seeds (using the vault-pinned `canonical_mint` /
/// `market`) and the hardcoded log-authority constant.
#[allow(clippy::too_many_arguments)]
/// The order-only subset of [`require_pinned_ancillary`].
///
/// `rebalance_hedge` places a market order and moves no margin, so it never
/// loads the Ember custody accounts. Rather than pass dummies to satisfy the
/// wider check — which would train the eye to accept placeholders in a pin — it
/// verifies exactly what it does carry: the spline is the one derived from this
/// market, and the log authority is Phoenix's own.
pub fn require_pinned_ancillary_market(
    spline_collection: &Pubkey,
    log_authority: &Pubkey,
    market: &Pubkey,
) -> Result<()> {
    require_keys_eq!(
        *spline_collection,
        spline_pda(market).0,
        KsusdError::InvalidParams
    );
    require_keys_eq!(*log_authority, phoenix_log_authority(), KsusdError::InvalidParams);
    Ok(())
}

pub fn require_pinned_ancillary(
    ember_state: &Pubkey,
    ember_vault: &Pubkey,
    global_vault: &Pubkey,
    spline_collection: &Pubkey,
    log_authority: &Pubkey,
    canonical_mint: &Pubkey,
    market: &Pubkey,
) -> Result<()> {
    require_keys_eq!(*ember_state, ember_state_pda().0, KsusdError::InvalidParams);
    require_keys_eq!(*ember_vault, ember_vault_pda().0, KsusdError::InvalidParams);
    require_keys_eq!(
        *global_vault,
        global_vault_pda(canonical_mint).0,
        KsusdError::InvalidParams
    );
    require_keys_eq!(
        *spline_collection,
        spline_pda(market).0,
        KsusdError::InvalidParams
    );
    require_keys_eq!(*log_authority, phoenix_log_authority(), KsusdError::InvalidParams);
    Ok(())
}

// ============================================================================
// Order side + IOC market-order packet
// ============================================================================

/// Phoenix Side: Bid = 0 (buy), Ask = 1 (sell). SHORT opens with Ask; a
/// reduce-only Bid closes it.
#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Side {
    Bid = 0,
    Ask = 1,
}

pub const SELF_TRADE_ABORT: u8 = 0;
pub const ORDER_FLAGS_NONE: u8 = 0;
pub const ORDER_FLAGS_REDUCE_ONLY: u8 = 128;

/// Serialize the PlaceMarketOrder instruction data:
///   disc(8) || IOC tag(=2) || Borsh(OrderPacket::ImmediateOrCancel fields)
///
/// Market order => price_in_ticks = None, bounded by min_*_lots_to_fill.
fn build_market_order_data(
    side: Side,
    num_base_lots: u64,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    client_order_id: u128,
    order_flags: u8,
    cancel_existing: bool,
) -> Vec<u8> {
    let mut d = Vec::with_capacity(96);
    d.extend_from_slice(&ix_disc::PLACE_MARKET_ORDER);
    d.push(2u8); // OrderPacketKind::ImmediateOrCancel variant tag
    d.push(side as u8);
    d.push(0u8); // price_in_ticks: Option<u64> = None
    d.extend_from_slice(&num_base_lots.to_le_bytes());
    d.push(0u8); // num_quote_lots: Option<u64> = None
    d.extend_from_slice(&min_base_lots_to_fill.to_le_bytes());
    d.extend_from_slice(&min_quote_lots_to_fill.to_le_bytes());
    d.push(SELF_TRADE_ABORT); // self_trade_behavior
    d.push(0u8); // match_limit: Option<u64> = None
    d.extend_from_slice(&client_order_id.to_le_bytes()); // [u8;16]
    d.push(0u8); // last_valid_slot: Option<u64> = None
    d.push(order_flags);
    d.push(cancel_existing as u8);
    d
}

// Trader onboarding (register + enable CAN_DEPOSIT/WITHDRAW capabilities) is an
// OFF-CHAIN operational step: the keeper/admin runs it via the Rise SDK using
// Ellipsis's builder grant. It is intentionally NOT a program instruction — the
// reference on-chain onboarder isn't deployed on mainnet, and onboarding a
// PDA-authority trader is Ellipsis-server-side. The program only needs the
// runtime trade CPIs below.

// ============================================================================
// CPI: Ember deposit / withdraw (USDC <-> canonical token)
// ============================================================================

/// Ember `deposit`: USDC -> canonical collateral token into the trader's
/// Phoenix-token ATA. `amount` in USDC base units (6 dp).
#[allow(clippy::too_many_arguments)]
pub fn ember_deposit<'info>(
    ember_program: &AccountInfo<'info>,
    trader_authority: &AccountInfo<'info>,
    ember_state: &AccountInfo<'info>,
    usdc_mint: &AccountInfo<'info>,
    canonical_mint: &AccountInfo<'info>,
    trader_usdc_account: &AccountInfo<'info>,
    trader_phoenix_account: &AccountInfo<'info>,
    ember_vault: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(*ember_program.key == ember_program_id(), KsusdError::EmberCpiFailed);
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&ix_disc::EMBER_DEPOSIT);
    data.extend_from_slice(&amount.to_le_bytes());

    let metas = vec![
        AccountMeta::new_readonly(*trader_authority.key, true),
        AccountMeta::new_readonly(*ember_state.key, false),
        AccountMeta::new_readonly(*usdc_mint.key, false),
        AccountMeta::new(*canonical_mint.key, false),
        AccountMeta::new(*trader_usdc_account.key, false),
        AccountMeta::new(*trader_phoenix_account.key, false),
        AccountMeta::new(*ember_vault.key, false),
        AccountMeta::new_readonly(*token_program.key, false),
    ];
    let ix = Instruction { program_id: *ember_program.key, accounts: metas, data };
    invoke_signed(
        &ix,
        &[
            trader_authority.clone(),
            ember_state.clone(),
            usdc_mint.clone(),
            canonical_mint.clone(),
            trader_usdc_account.clone(),
            trader_phoenix_account.clone(),
            ember_vault.clone(),
            token_program.clone(),
        ],
        signer_seeds,
    )
    .map_err(|_| KsusdError::EmberCpiFailed.into())
}

/// Ember `withdraw`: canonical token -> USDC. `amount = None` withdraws all.
#[allow(clippy::too_many_arguments)]
pub fn ember_withdraw<'info>(
    ember_program: &AccountInfo<'info>,
    trader_authority: &AccountInfo<'info>,
    ember_state: &AccountInfo<'info>,
    usdc_mint: &AccountInfo<'info>,
    canonical_mint: &AccountInfo<'info>,
    trader_usdc_account: &AccountInfo<'info>,
    trader_phoenix_account: &AccountInfo<'info>,
    ember_vault: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    amount: Option<u64>,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(*ember_program.key == ember_program_id(), KsusdError::EmberCpiFailed);
    let mut data = Vec::with_capacity(17);
    data.extend_from_slice(&ix_disc::EMBER_WITHDRAW);
    match amount {
        None => data.push(0u8),
        Some(a) => {
            data.push(1u8);
            data.extend_from_slice(&a.to_le_bytes());
        }
    }

    let metas = vec![
        AccountMeta::new_readonly(*trader_authority.key, true),
        AccountMeta::new_readonly(*ember_state.key, false),
        AccountMeta::new_readonly(*usdc_mint.key, false),
        AccountMeta::new(*canonical_mint.key, false),
        AccountMeta::new(*trader_usdc_account.key, false),
        AccountMeta::new(*trader_phoenix_account.key, false),
        AccountMeta::new(*ember_vault.key, false),
        AccountMeta::new_readonly(*token_program.key, false),
    ];
    let ix = Instruction { program_id: *ember_program.key, accounts: metas, data };
    invoke_signed(
        &ix,
        &[
            trader_authority.clone(),
            ember_state.clone(),
            usdc_mint.clone(),
            canonical_mint.clone(),
            trader_usdc_account.clone(),
            trader_phoenix_account.clone(),
            ember_vault.clone(),
            token_program.clone(),
        ],
        signer_seeds,
    )
    .map_err(|_| KsusdError::EmberCpiFailed.into())
}

// ============================================================================
// CPI: Phoenix DepositFunds / WithdrawFunds (canonical <-> trader margin)
// ============================================================================

/// Phoenix `DepositFunds`: canonical token from the ATA into the trader margin
/// account. Appends the arena slices as trailing writable accounts.
#[allow(clippy::too_many_arguments)]
pub fn phoenix_deposit<'info>(
    phoenix_program: &AccountInfo<'info>,
    log_authority: &AccountInfo<'info>,
    global_config: &AccountInfo<'info>,
    trader_authority: &AccountInfo<'info>,
    trader_token_account: &AccountInfo<'info>,
    trader_account: &AccountInfo<'info>,
    global_vault: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    arenas: &[AccountInfo<'info>],
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(*phoenix_program.key == phoenix_program_id(), KsusdError::PhoenixCpiFailed);
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&ix_disc::DEPOSIT_FUNDS);
    data.extend_from_slice(&amount.to_le_bytes());

    let mut metas = vec![
        AccountMeta::new_readonly(*phoenix_program.key, false),
        AccountMeta::new_readonly(*log_authority.key, false),
        AccountMeta::new(*global_config.key, false),
        AccountMeta::new_readonly(*trader_authority.key, true),
        AccountMeta::new(*trader_token_account.key, false),
        AccountMeta::new(*trader_account.key, false),
        AccountMeta::new(*global_vault.key, false),
        AccountMeta::new_readonly(*token_program.key, false),
    ];
    let mut infos = vec![
        phoenix_program.clone(),
        log_authority.clone(),
        global_config.clone(),
        trader_authority.clone(),
        trader_token_account.clone(),
        trader_account.clone(),
        global_vault.clone(),
        token_program.clone(),
    ];
    for a in arenas {
        metas.push(AccountMeta::new(*a.key, false));
        infos.push(a.clone());
    }

    let ix = Instruction { program_id: *phoenix_program.key, accounts: metas, data };
    invoke_signed(&ix, &infos, signer_seeds).map_err(|_| KsusdError::PhoenixCpiFailed.into())
}

/// Phoenix `WithdrawFunds`: canonical token from the trader margin account back
/// to the ATA. `withdraw_queue` is passed as the final trailing account.
#[allow(clippy::too_many_arguments)]
pub fn phoenix_withdraw<'info>(
    phoenix_program: &AccountInfo<'info>,
    log_authority: &AccountInfo<'info>,
    global_config: &AccountInfo<'info>,
    trader_authority: &AccountInfo<'info>,
    trader_account: &AccountInfo<'info>,
    perp_asset_map: &AccountInfo<'info>,
    global_vault: &AccountInfo<'info>,
    trader_token_account: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    arenas: &[AccountInfo<'info>],
    withdraw_queue: &AccountInfo<'info>,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(*phoenix_program.key == phoenix_program_id(), KsusdError::PhoenixCpiFailed);
    let mut data = Vec::with_capacity(16);
    data.extend_from_slice(&ix_disc::WITHDRAW_FUNDS);
    data.extend_from_slice(&amount.to_le_bytes());

    let mut metas = vec![
        AccountMeta::new_readonly(*phoenix_program.key, false),
        AccountMeta::new_readonly(*log_authority.key, false),
        AccountMeta::new(*global_config.key, false),
        AccountMeta::new_readonly(*trader_authority.key, true),
        AccountMeta::new(*trader_account.key, false),
        AccountMeta::new(*perp_asset_map.key, false),
        AccountMeta::new(*global_vault.key, false),
        AccountMeta::new(*trader_token_account.key, false),
        AccountMeta::new_readonly(*token_program.key, false),
    ];
    let mut infos = vec![
        phoenix_program.clone(),
        log_authority.clone(),
        global_config.clone(),
        trader_authority.clone(),
        trader_account.clone(),
        perp_asset_map.clone(),
        global_vault.clone(),
        trader_token_account.clone(),
        token_program.clone(),
    ];
    for a in arenas {
        metas.push(AccountMeta::new(*a.key, false));
        infos.push(a.clone());
    }
    metas.push(AccountMeta::new(*withdraw_queue.key, false));
    infos.push(withdraw_queue.clone());

    let ix = Instruction { program_id: *phoenix_program.key, accounts: metas, data };
    invoke_signed(&ix, &infos, signer_seeds).map_err(|_| KsusdError::PhoenixCpiFailed.into())
}

// ============================================================================
// CPI: place market order (open short / reduce-only close)
// ============================================================================

/// Phoenix `PlaceMarketOrder`. `orderbook` = the SOL-PERP market account;
/// `spline_collection` = ["spline", orderbook] PDA. Arena slices go between the
/// perp_asset_map and the orderbook. Use `Side::Ask` to open a short and
/// `Side::Bid` + `reduce_only = true` to close it.
#[allow(clippy::too_many_arguments)]
pub fn place_market_order<'info>(
    phoenix_program: &AccountInfo<'info>,
    log_authority: &AccountInfo<'info>,
    global_config: &AccountInfo<'info>,
    trader_authority: &AccountInfo<'info>,
    trader_account: &AccountInfo<'info>,
    perp_asset_map: &AccountInfo<'info>,
    arenas: &[AccountInfo<'info>],
    orderbook: &AccountInfo<'info>,
    spline_collection: &AccountInfo<'info>,
    side: Side,
    num_base_lots: u64,
    min_base_lots_to_fill: u64,
    min_quote_lots_to_fill: u64,
    client_order_id: u128,
    reduce_only: bool,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(*phoenix_program.key == phoenix_program_id(), KsusdError::PhoenixCpiFailed);
    let order_flags = if reduce_only { ORDER_FLAGS_REDUCE_ONLY } else { ORDER_FLAGS_NONE };
    let data = build_market_order_data(
        side,
        num_base_lots,
        min_base_lots_to_fill,
        min_quote_lots_to_fill,
        client_order_id,
        order_flags,
        false, // cancel_existing
    );

    let mut metas = vec![
        AccountMeta::new_readonly(*phoenix_program.key, false),
        AccountMeta::new_readonly(*log_authority.key, false),
        AccountMeta::new(*global_config.key, false),
        AccountMeta::new_readonly(*trader_authority.key, true),
        AccountMeta::new(*trader_account.key, false),
        AccountMeta::new(*perp_asset_map.key, false),
    ];
    let mut infos = vec![
        phoenix_program.clone(),
        log_authority.clone(),
        global_config.clone(),
        trader_authority.clone(),
        trader_account.clone(),
        perp_asset_map.clone(),
    ];
    for a in arenas {
        metas.push(AccountMeta::new(*a.key, false));
        infos.push(a.clone());
    }
    metas.push(AccountMeta::new(*orderbook.key, false));
    infos.push(orderbook.clone());
    metas.push(AccountMeta::new(*spline_collection.key, false));
    infos.push(spline_collection.clone());

    let ix = Instruction { program_id: *phoenix_program.key, accounts: metas, data };
    invoke_signed(&ix, &infos, signer_seeds).map_err(|_| KsusdError::PhoenixCpiFailed.into())
}

// ============================================================================
// Reading trader position (direct deserialization)
// ============================================================================
//
// Trader account = TraderHeader (224 bytes) + position-map header (16 B) +
// capacity * 40-byte entries starting at offset 240. Each entry = 8-byte
// asset-id key + TraderPosition (32 B): base_lot_position:i64 @ entry+8 (signed;
// < 0 = short). Account-level cash collateral is quote_lot_collateral:i64 @ 88.

const TRADER_QUOTE_COLLATERAL_OFFSET: usize = 88;
const TRADER_POSMAP_ENTRIES_OFFSET: usize = 240;
const TRADER_POSMAP_STRIDE: usize = 40;

const TRADER_POSMAP_MIN_LEN: usize = TRADER_POSMAP_ENTRIES_OFFSET.saturating_add(TRADER_POSMAP_STRIDE);

/// Read the signed base-lot position for `asset_id` from a trader account.
/// Returns 0 if the asset has no entry. Negative = short.
pub fn read_trader_base_lots(trader_data: &[u8], asset_id: u64) -> i64 {
    if trader_data.len() < TRADER_POSMAP_MIN_LEN {
        return 0;
    }
    // capacity @ 232 (u64)
    let cap = u64::from_le_bytes(trader_data[232..240].try_into().unwrap_or([0; 8])) as usize;
    for i in 0..cap {
        let base = match i.checked_mul(TRADER_POSMAP_STRIDE).and_then(|o| o.checked_add(TRADER_POSMAP_ENTRIES_OFFSET)) {
            Some(b) => b,
            None => break,
        };
        let key_end = base.saturating_add(8);
        let bl_end = base.saturating_add(16);
        if bl_end > trader_data.len() {
            break;
        }
        let key = u64::from_le_bytes(trader_data[base..key_end].try_into().unwrap_or([0; 8]));
        if key == asset_id {
            return i64::from_le_bytes(trader_data[key_end..bl_end].try_into().unwrap_or([0; 8]));
        }
    }
    0
}

/// Byte offset of the position's signed quote balance, WITHIN a posmap entry.
///
/// Measured, not guessed. `scripts/fork/trader-layout-probe.ts` opened real
/// shorts on a mainnet fork and diffed the account word by word. One fill was
/// not enough to identify it: at 1 lot the field read 957,300, and
/// `0.01 SOL x $95.73 x 1e6` and `$95.73 x 1e4` are the same number — a size and
/// a price are indistinguishable at size one. Re-opening at 7 lots read
/// 6,650,700, so it scales with SIZE and is a notional, not an entry price.
///
/// The confirmation is that marking each fill against the Pyth price of the
/// moment reproduces the venue's own slippage to the basis point: +16 bps of
/// unrealized PnL on the 1-lot fill, which printed 16 bps above the mark, and
/// -59 bps on the 7-lot, which walked deeper into the book. A misread field
/// would not reproduce the book's behaviour.
const POSMAP_QUOTE_ENTRY_OFFSET: usize = 16;

/// Signed base lots AND the position's quote balance, for one asset.
///
/// Returns `(0, 0)` when the trader holds no entry for `asset_id`.
pub fn read_trader_position(trader_data: &[u8], asset_id: u64) -> (i64, i64) {
    if trader_data.len() < TRADER_POSMAP_MIN_LEN {
        return (0, 0);
    }
    let cap = u64::from_le_bytes(trader_data[232..240].try_into().unwrap_or([0; 8])) as usize;
    for i in 0..cap {
        let base = match i
            .checked_mul(TRADER_POSMAP_STRIDE)
            .and_then(|o| o.checked_add(TRADER_POSMAP_ENTRIES_OFFSET))
        {
            Some(b) => b,
            None => break,
        };
        let quote_end = base.saturating_add(POSMAP_QUOTE_ENTRY_OFFSET).saturating_add(8);
        if quote_end > trader_data.len() {
            break;
        }
        let key = u64::from_le_bytes(trader_data[base..base + 8].try_into().unwrap_or([0; 8]));
        if key == asset_id {
            let lots = i64::from_le_bytes(trader_data[base + 8..base + 16].try_into().unwrap_or([0; 8]));
            let quote = i64::from_le_bytes(
                trader_data[base + POSMAP_QUOTE_ENTRY_OFFSET..quote_end]
                    .try_into()
                    .unwrap_or([0; 8]),
            );
            return (lots, quote);
        }
    }
    (0, 0)
}

/// Assert a realized fill sits within `max_slippage_bps` of the oracle mark.
///
/// The Phoenix successor to the Drift-era `assert_fill_price_within` (audit
/// finding #28, re-opened as PHX1). Phoenix's IOC packet *can* carry a price
/// limit, but expressing one needs the market's tick and quote-lot size, which
/// this program deliberately does not read. So the bound is asserted after the
/// fact, from the position delta the trader account already records — the same
/// shape the Drift fix used, and off data `attest_nav` is already trusted to
/// value NAV from.
///
/// `quote_entry` is the position's signed quote balance: selling base credits
/// it, buying base debits it. A fill's implied notional is therefore the change
/// in that balance, and its implied price is that over the lots filled.
///
/// Callers assert their own fill-size floors; a zero fill is not this
/// function's business and passes.
pub fn assert_fill_price_within(
    base_lots_before: i64,
    quote_entry_before: i64,
    base_lots_after: i64,
    quote_entry_after: i64,
    base_lot_size_1e9: u64,
    sol_price_1e8: u64,
    max_slippage_bps: u16,
) -> Result<()> {
    let lots_delta = (base_lots_after as i128).saturating_sub(base_lots_before as i128);
    let filled = lots_delta.unsigned_abs();
    if filled == 0 {
        return Ok(());
    }
    let quote_delta = (quote_entry_after as i128).saturating_sub(quote_entry_before as i128);

    let filled_u64 = if filled > u64::MAX as u128 { return err!(KsusdError::MathOverflow) } else { filled as u64 };
    let expected = crate::state::vault::lots_to_usdc(filled_u64, base_lot_size_1e9, sol_price_1e8);
    // No mark to judge against — a zero oracle price is caught upstream by the
    // oracle reader, so this only trips on a dust-sized lot size.
    if expected == 0 {
        return Ok(());
    }
    let tolerance = expected.saturating_mul(max_slippage_bps as u128) / 10_000;

    if lots_delta < 0 {
        // Sold base — opening or adding to a short. Quote must be credited, and
        // receiving materially LESS than the mark is the bad fill.
        require!(quote_delta > 0, KsusdError::PhoenixCpiFailed);
        let received = quote_delta.unsigned_abs();
        require!(
            received.saturating_add(tolerance) >= expected,
            KsusdError::SlippageExceeded
        );
    } else {
        // Bought base — closing or reducing a short. Quote must be debited, and
        // paying materially MORE than the mark is the bad fill.
        require!(quote_delta < 0, KsusdError::PhoenixCpiFailed);
        let paid = quote_delta.unsigned_abs();
        require!(
            paid <= expected.saturating_add(tolerance),
            KsusdError::SlippageExceeded
        );
    }
    Ok(())
}

/// Read account-level quote-lot collateral (i64) from a trader account.
pub fn read_trader_quote_collateral(trader_data: &[u8]) -> i64 {
    let end = TRADER_QUOTE_COLLATERAL_OFFSET.saturating_add(8);
    if trader_data.len() < end {
        return 0;
    }
    i64::from_le_bytes(
        trader_data[TRADER_QUOTE_COLLATERAL_OFFSET..end].try_into().unwrap_or([0; 8]),
    )
}

#[cfg(test)]
mod trader_layout_tests {
    use super::*;

    /// A real Phoenix trader account, written by a real `register_trader` CPI on
    /// the mainnet fork and kept at `scripts/fork/fixtures/trader-enabled.json`.
    const REAL_TRADER_LEN: usize = 5_360;
    const REAL_TRADER_CAPACITY: usize = 128;

    /// The position map is a fixed-capacity array at the tail of the account, so
    /// `entries_offset + capacity * stride` must land exactly on the account
    /// length. Checked against the real 5,360-byte account: 240 + 128*40 = 5360.
    ///
    /// This is what pins `TRADER_POSMAP_ENTRIES_OFFSET` and
    /// `TRADER_POSMAP_STRIDE` to something other than a guess — `open_position`
    /// reads the realized fill through them (finding F10), and a wrong stride
    /// would silently return 0 for every asset.
    #[test]
    fn posmap_geometry_matches_a_real_trader_account() {
        assert_eq!(
            TRADER_POSMAP_ENTRIES_OFFSET + REAL_TRADER_CAPACITY * TRADER_POSMAP_STRIDE,
            REAL_TRADER_LEN,
            "position-map geometry no longer accounts for the whole trader account"
        );
    }

    #[test]
    fn quote_collateral_sits_inside_the_header() {
        // The header runs to TRADER_POSMAP_ENTRIES_OFFSET; collateral must be
        // inside it, not overlapping the position map.
        assert!(TRADER_QUOTE_COLLATERAL_OFFSET + 8 <= TRADER_POSMAP_ENTRIES_OFFSET);
    }

    #[test]
    fn short_buffers_read_as_no_position_rather_than_panicking() {
        // Defensive: a truncated or wrong-type account must not index OOB.
        assert_eq!(read_trader_base_lots(&[], 1), 0);
        assert_eq!(read_trader_base_lots(&[0u8; 100], 1), 0);
        assert_eq!(read_trader_quote_collateral(&[0u8; 10]), 0);
    }

    #[test]
    fn a_capacity_larger_than_the_account_stops_at_the_end() {
        // Garbage capacity must not walk off the buffer.
        let mut data = vec![0u8; TRADER_POSMAP_MIN_LEN];
        data[232..240].copy_from_slice(&u64::MAX.to_le_bytes());
        assert_eq!(read_trader_base_lots(&data, 7), 0);
    }

    /// The close paths size their margin withdrawal from this, NOT from
    /// `vault.usdc_margin_posted`. Measured on a mainnet fork: 20.000000 USDC
    /// posted at open read back as 19.999734 after one settle — funding and fees
    /// had moved it by 266 units. Withdrawing the posted figure was rejected
    /// `InsufficientMargin`, which reverted `close_position` AND the
    /// permissionless `emergency_close`, stranding the vault in Normal mode with
    /// no working exit.
    #[test]
    fn quote_collateral_round_trips_a_realistic_post_funding_balance() {
        let mut data = vec![0u8; REAL_TRADER_LEN];
        // Slightly BELOW what was posted — the case that bricked both exits.
        data[TRADER_QUOTE_COLLATERAL_OFFSET..TRADER_QUOTE_COLLATERAL_OFFSET + 8]
            .copy_from_slice(&19_999_734i64.to_le_bytes());
        assert_eq!(read_trader_quote_collateral(&data), 19_999_734);

        // And ABOVE, which happens when the short is paid funding. Withdrawing
        // only the posted amount would strand the profit on the venue.
        data[TRADER_QUOTE_COLLATERAL_OFFSET..TRADER_QUOTE_COLLATERAL_OFFSET + 8]
            .copy_from_slice(&20_150_000i64.to_le_bytes());
        assert_eq!(read_trader_quote_collateral(&data), 20_150_000);
    }

    #[test]
    fn a_negative_collateral_reading_is_not_withdrawn() {
        // The close paths clamp to 0 rather than casting a negative to a huge u64.
        let mut data = vec![0u8; REAL_TRADER_LEN];
        data[TRADER_QUOTE_COLLATERAL_OFFSET..TRADER_QUOTE_COLLATERAL_OFFSET + 8]
            .copy_from_slice(&(-5_000i64).to_le_bytes());
        let raw = read_trader_quote_collateral(&data);
        assert!(raw < 0);
        assert_eq!(if raw > 0 { raw as u64 } else { 0 }, 0);
    }

    #[test]
    fn finds_a_short_position_by_asset_id() {
        let mut data = vec![0u8; REAL_TRADER_LEN];
        data[232..240].copy_from_slice(&(REAL_TRADER_CAPACITY as u64).to_le_bytes());
        // Third slot: asset 42 holding a 1,500-lot short.
        let base = TRADER_POSMAP_ENTRIES_OFFSET + 2 * TRADER_POSMAP_STRIDE;
        data[base..base + 8].copy_from_slice(&42u64.to_le_bytes());
        data[base + 8..base + 16].copy_from_slice(&(-1_500i64).to_le_bytes());

        assert_eq!(read_trader_base_lots(&data, 42), -1_500);
        assert_eq!(read_trader_base_lots(&data, 43), 0, "absent asset reads as flat");
    }
}

#[cfg(test)]
mod fill_price_tests {
    use super::*;

    // SOL-PERP: one base lot is 0.01 SOL, and the fork fixture's 7-lot short
    // marked against a ~$95 Pyth price. lots_to_usdc(7) = 6_650_000 (USDC 6dp),
    // which is the same order as the captured quote_entry of 6_650_700 — the
    // difference being the entry slippage this function exists to bound.
    const LOT_1E9: u64 = 10_000_000;
    const SOL_1E8: u64 = 9_500_000_000;
    const MARK_7_LOTS: i64 = 6_650_000;

    fn open_short(received: i64, bps: u16) -> Result<()> {
        assert_fill_price_within(0, 0, -7, received, LOT_1E9, SOL_1E8, bps)
    }
    fn buy_back(paid: i64, bps: u16) -> Result<()> {
        assert_fill_price_within(-7, MARK_7_LOTS, 0, MARK_7_LOTS - paid, LOT_1E9, SOL_1E8, bps)
    }

    #[test]
    fn a_fill_at_the_mark_passes() {
        assert!(open_short(MARK_7_LOTS, 50).is_ok());
        assert!(buy_back(MARK_7_LOTS, 50).is_ok());
    }

    #[test]
    fn a_short_filled_below_the_mark_fails_once_it_clears_tolerance() {
        // 59 bps under the mark — the fork's own 7-lot fill, which walked the book.
        let received = MARK_7_LOTS - (MARK_7_LOTS * 59 / 10_000);
        assert!(open_short(received, 50).is_err(), "59bps must fail a 50bps bound");
        assert!(open_short(received, 100).is_ok(), "59bps must pass a 100bps bound");
    }

    #[test]
    fn a_buyback_paying_over_the_mark_fails() {
        let paid = MARK_7_LOTS + (MARK_7_LOTS * 200 / 10_000);
        assert!(buy_back(paid, 50).is_err());
        assert!(buy_back(paid, 300).is_ok());
    }

    /// The P1 attack: a permissionless `emergency_close` caller passing zero
    /// bounds and taking the other side. Receiving nothing for the base sold,
    /// or paying a wild price to buy it back, must not survive.
    #[test]
    fn the_zero_bound_attack_is_rejected() {
        assert!(open_short(1, 50).is_err(), "sold 7 lots for 1 unit of quote");
        assert!(buy_back(MARK_7_LOTS * 5, 50).is_err(), "paid 5x the mark");
    }

    #[test]
    fn a_zero_fill_is_not_this_functions_business() {
        assert!(assert_fill_price_within(-7, MARK_7_LOTS, -7, MARK_7_LOTS, LOT_1E9, SOL_1E8, 50).is_ok());
    }

    /// Quote must move opposite to base. If it doesn't, the field was misread
    /// or the venue did something unexpected — either way, stop.
    #[test]
    fn a_quote_balance_moving_the_wrong_way_is_rejected() {
        assert!(assert_fill_price_within(0, 0, -7, -100, LOT_1E9, SOL_1E8, 50).is_err());
        assert!(assert_fill_price_within(-7, MARK_7_LOTS, 0, MARK_7_LOTS + 100, LOT_1E9, SOL_1E8, 50).is_err());
    }
}
