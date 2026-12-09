//! The ksUSD vault.
//!
//! Holders deposit USDC and receive ksUSD, a share of the vault. The vault holds
//! jitoSOL for its staking yield and shorts the same amount of SOL on Phoenix, or,
//! when that does not pay, lends its USDC on Kamino.

use anchor_lang::prelude::*;

pub mod errors;
pub mod instructions;
pub mod state;
pub mod utils;

use instructions::*;

declare_id!("E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ");

#[program]
pub mod keystone_finance {
    use super::*;

    // ─── One-time setup ──────────────────────────────────────────────────────

    pub fn initialize(ctx: Context<Initialize>, params: InitializeParams) -> Result<()> {
        initialize::handler(ctx, params)
    }

    pub fn enable_phoenix(ctx: Context<EnablePhoenix>, perp_asset_id: u64) -> Result<()> {
        enable_phoenix::handler(ctx, perp_asset_id)
    }

    pub fn enable_lending(ctx: Context<EnableLending>) -> Result<()> {
        enable_lending::handler(ctx)
    }

    pub fn set_oracles(ctx: Context<SetOracles>) -> Result<()> {
        set_oracles::handler(ctx)
    }

    // ─── User flow ───────────────────────────────────────────────────────────

    pub fn deposit(ctx: Context<Deposit>, usdc_amount: u64) -> Result<()> {
        deposit::handler(ctx, usdc_amount)
    }

    pub fn withdraw_instant(ctx: Context<WithdrawInstant>, shares: u64) -> Result<()> {
        withdraw_instant::handler(ctx, shares)
    }

    pub fn request_withdrawal(ctx: Context<RequestWithdrawal>, shares: u64) -> Result<()> {
        request_withdrawal::handler(ctx, shares)
    }

    pub fn process_withdrawal(ctx: Context<ProcessWithdrawal>) -> Result<()> {
        process_withdrawal::handler(ctx)
    }

    pub fn claim_wind_down(ctx: Context<ClaimWindDown>, shares: u64) -> Result<()> {
        claim_wind_down::handler(ctx, shares)
    }

    // ─── Strategy (keeper-gated) ─────────────────────────────────────────────

    #[allow(clippy::too_many_arguments)]
    pub fn open_position<'info>(
        ctx: Context<'_, '_, '_, 'info, OpenPosition<'info>>,
        usdc_amount: u64,
        margin_usdc: u64,
        max_short_base_lots: u64,
        min_base_lots_to_fill: u64,
        min_quote_lots_to_fill: u64,
        min_jitosol_out: u64,
        jupiter_swap_data: Vec<u8>,
        jupiter_account_count: u8,
        arena_account_count: u8,
    ) -> Result<()> {
        open_position::handler(
            ctx,
            usdc_amount,
            margin_usdc,
            max_short_base_lots,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
            min_jitosol_out,
            jupiter_swap_data,
            jupiter_account_count,
            arena_account_count,
        )
    }

    // Both halves of the hedge move in one transaction. `open_position` buys
    // jitoSOL on Jupiter and shorts SOL on Phoenix; `close_position` and
    // `reduce_position` do the reverse. Either all of it lands or none of it does,
    // and no other transaction can see the vault in between. That is only possible
    // because Phoenix is an on-chain order book.
    //
    // `rebalance_hedge` moves the short alone, because it corrects the jitoSOL
    // growing in value rather than a trade. It only ever moves the net exposure
    // toward zero.
    //
    // Collateral never falls under a short that stays the same size. There is no
    // instruction to withdraw margin: `close_position` returns all of it, and
    // `reduce_position` returns a share of it with the part of the position it
    // closes.

    #[allow(clippy::too_many_arguments)]
    pub fn close_position<'info>(
        ctx: Context<'_, '_, '_, 'info, ClosePosition<'info>>,
        arena_account_count: u8,
        min_base_lots_to_fill: u64,
        min_quote_lots_to_fill: u64,
        min_usdc_out: u64,
        jupiter_swap_data: Vec<u8>,
    ) -> Result<()> {
        close_position::handler(
            ctx,
            arena_account_count,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
            min_usdc_out,
            jupiter_swap_data,
        )
    }

    pub fn settle<'info>(
        ctx: Context<'_, '_, '_, 'info, Settle<'info>>,
        funding_apr_bps_now: i32,
    ) -> Result<()> {
        settle::handler(ctx, funding_apr_bps_now)
    }

    /// Resize the perp short so it matches the jitoSOL leg in SOL units.
    ///
    /// Takes no size argument on purpose: the program reads the spot leg, the
    /// redemption rate and the venue's own position and computes the target
    /// itself. The keeper decides only when to call and what fill floors it will
    /// accept. See `rebalance_hedge.rs` for why the drift exists at all.
    pub fn rebalance_hedge<'info>(
        ctx: Context<'_, '_, '_, 'info, RebalanceHedge<'info>>,
        arena_account_count: u8,
        min_base_lots_to_fill: u64,
        min_quote_lots_to_fill: u64,
    ) -> Result<()> {
        rebalance_hedge::handler(
            ctx,
            arena_account_count,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
        )
    }

    /// De-lever proportionally: buy back part of the short, sell the matching
    /// slice of the spot leg, route the proceeds to the buffer or back to margin.
    ///
    /// Permissionless once margin health falls below `hard_margin_floor_bps`,
    /// and in that case restricted to `Margin` — see `reduce_position.rs`.
    #[allow(clippy::too_many_arguments)]
    pub fn reduce_position<'info>(
        ctx: Context<'_, '_, '_, 'info, ReducePosition<'info>>,
        lots: u64,
        arena_account_count: u8,
        min_base_lots_to_fill: u64,
        min_quote_lots_to_fill: u64,
        min_usdc_out: u64,
        jupiter_swap_data: Vec<u8>,
        destination: ReduceDestination,
    ) -> Result<()> {
        reduce_position::handler(
            ctx,
            lots,
            arena_account_count,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
            min_usdc_out,
            jupiter_swap_data,
            destination,
        )
    }

    pub fn attest_nav(ctx: Context<AttestNav>, new_nav_usdc: u64) -> Result<()> {
        attest_nav::handler(ctx, new_nav_usdc)
    }

    /// Top up Phoenix margin on a live position. The keeper's only defence
    /// against liquidation — see `add_margin.rs` for why a static buffer isn't
    /// one.
    pub fn add_margin<'info>(
        ctx: Context<'_, '_, '_, 'info, AddMargin<'info>>,
        usdc_amount: u64,
        arena_account_count: u8,
    ) -> Result<()> {
        add_margin::handler(ctx, usdc_amount, arena_account_count)
    }

    pub fn lend_idle_usdc(ctx: Context<LendIdleUsdc>, usdc_amount: u64) -> Result<()> {
        lend_idle_usdc::handler(ctx, usdc_amount)
    }

    pub fn unlend_usdc(ctx: Context<UnlendUsdc>, collateral_amount: u64) -> Result<()> {
        unlend_usdc::handler(ctx, collateral_amount)
    }

    pub fn emergency_close<'info>(
        ctx: Context<'_, '_, '_, 'info, EmergencyClose<'info>>,
        arena_account_count: u8,
        min_base_lots_to_fill: u64,
        min_quote_lots_to_fill: u64,
        jupiter_swap_data: Vec<u8>,
    ) -> Result<()> {
        emergency_close::handler(
            ctx,
            arena_account_count,
            min_base_lots_to_fill,
            min_quote_lots_to_fill,
            jupiter_swap_data,
        )
    }

    // ─── Admin ───────────────────────────────────────────────────────────────

    pub fn collect_fees(ctx: Context<CollectFees>) -> Result<()> {
        admin::collect_fees_handler(ctx)
    }

    pub fn set_pause(ctx: Context<SetPause>, paused: bool) -> Result<()> {
        admin::set_pause_handler(ctx, paused)
    }

    pub fn update_params(ctx: Context<UpdateParams>, args: UpdateParamsArgs) -> Result<()> {
        admin::update_params_handler(ctx, args)
    }

    pub fn transfer_admin(ctx: Context<TransferAdmin>, new_admin: Pubkey) -> Result<()> {
        admin::transfer_admin_handler(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        admin::accept_admin_handler(ctx)
    }

    pub fn reset_peak(ctx: Context<ResetPeak>) -> Result<()> {
        admin::reset_peak_handler(ctx)
    }

    pub fn init_wind_down(ctx: Context<InitWindDown>) -> Result<()> {
        init_wind_down::handler(ctx)
    }
}
