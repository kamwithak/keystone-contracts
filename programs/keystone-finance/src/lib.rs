//! Keystone Finance — `ksUSD` vault.
//!
//! `ksUSD` is a carry-backed dollar share token backed by Solana's market
//! structure (Phoenix perp funding, jitoSOL staking, Kamino lending). Single
//! vault, three modes (Normal basis / Idle / WindDown).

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

    // ATOMIC HEDGING — the property the rest of the design rests on.
    //
    // Every instruction that changes exposure moves BOTH legs inside a single
    // transaction. `open_position` swaps USDC->jitoSOL on Jupiter and CPIs a
    // taker short on Phoenix; `close_position` and `reduce_position` do the
    // reverse. Either the whole thing lands or the whole thing reverts.
    //
    // The legs are still sequential within the handler, so there is an
    // intermediate instant where the book is one-sided. What there is not is an
    // OBSERVABLE one: Solana transactions do not interleave, so no other
    // transaction — no liquidator, no arbitrageur, no oracle update — can ever
    // see the vault mid-hedge or act on it. Delta is zero at every point any
    // other actor can measure it, and a failed leg unwinds the other rather
    // than stranding it.
    //
    // This is only available because Phoenix is an on-chain CLOB. A design that
    // hedges on a centralised venue has to LEG IN: buy spot, then place the
    // hedge in a separate system, carrying real directional exposure in
    // between, with no way to make the pair atomic. That gap is a risk this
    // vault structurally does not have, and it is why the venue choice is load
    // bearing rather than incidental.
    //
    // `rebalance_hedge` is the deliberate exception, and does not weaken this:
    // it moves the perp leg alone, because the drift it corrects comes from the
    // spot leg's SOL value growing rather than from any trade. It moves delta
    // TOWARD zero, never away from it.
    //
    // SCOPE RULE: the program ships what PREVENTS A LOSS. Anything that only
    // SAVES COST is handled by close+reopen, which the vault performs on its own
    // — it is parked ~33% of days, so it tears the book down and rebuilds it at
    // the next mode flip regardless.
    //
    // `increase_position` (grow a live short) and `remove_margin` (pull surplus
    // margin off the venue) were both written and then removed under that rule.
    // Neither prevented a loss: deposits wait for the next flip, and margin is
    // never trapped because `close_position` withdraws it in full.
    //
    // AMENDED 2026-08-24. Two instructions now resize a live position, and both
    // earn it under the same rule rather than around it:
    //
    //   - `rebalance_hedge` prevents a loss the old reasoning missed. jitoSOL
    //     appreciates against SOL at the staking rate, so a book left alone
    //     accumulates unhedged SOL exposure at ~1.6 bps/day. That is not a saved
    //     cost, it is a growing directional position the product promises not to
    //     hold — and close+reopen cannot fix it, because the vault is only
    //     parked ~33% of days and the drift compounds through the other 67%.
    //
    //   - `reduce_position` prevents the loss `add_margin` cannot. Once idle
    //     USDC and the Kamino balance are exhausted there is no other source of
    //     collateral, and the alternative — selling jitoSOL alone — leaves the
    //     vault net short into the rally that caused the shortfall.
    //
    // The one-directional margin surface survives in spirit: `reduce_position`
    // only pulls collateral off the venue while proportionally closing the
    // position it backed, so collateral still never falls on a short that stays
    // the same size.
    //
    // `add_margin` stays: see its module docs for why a fully hedged book still
    // gets liquidated without it.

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
