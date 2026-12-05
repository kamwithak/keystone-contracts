use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};

// ─────────────────────────────────────────────────────────────────────────────
// Pause / Unpause
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct SetPause<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,

    pub admin: Signer<'info>,
}

pub fn set_pause_handler(ctx: Context<SetPause>, paused: bool) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    // Don't allow unpausing if we're in WindDown.
    if vault.position_mode == PositionMode::WindDown {
        require!(paused, KsusdError::WindDownActive);
    }
    vault.paused = paused;
    msg!("Vault paused = {}", paused);
    emit!(PauseToggled { paused, timestamp: Clock::get()?.unix_timestamp });
    Ok(())
}

#[event]
pub struct PauseToggled {
    pub paused: bool,
    pub timestamp: i64,
}

// ─────────────────────────────────────────────────────────────────────────────
// Reset peak (drawdown anchor) — admin can clear sticky peak after recovery
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct ResetPeak<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    pub admin: Signer<'info>,
}

pub fn reset_peak_handler(ctx: Context<ResetPeak>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    let current = vault.share_price_1e9();
    // Only allow re-anchoring the drawdown peak after a *genuine full recovery*
    // (price back at or above the old peak). Otherwise an admin could walk NAV
    // down toward `emergency_close_dd_bps`, keep calling `reset_peak` to move the
    // peak to the lower current price + zero the consecutive-settle counter, and
    // indefinitely suppress the permissionless emergency-close circuit breaker
    // that protects shareholders (audit finding F4). At full recovery the peak is
    // already current, so this only clears the (now irrelevant) dd counter.
    require!(
        current >= vault.peak_share_price_1e9,
        KsusdError::DrawdownTriggerLatent
    );
    vault.peak_share_price_1e9 = current;
    vault.consecutive_dd_settles_observed = 0;
    msg!("Peak share price reset to current {}", current);
    emit!(PeakReset {
        new_peak_share_price_1e9: current,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct PeakReset {
    pub new_peak_share_price_1e9: u64,
    pub timestamp: i64,
}

// ─────────────────────────────────────────────────────────────────────────────
// Update parameters
// ─────────────────────────────────────────────────────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct UpdateParamsArgs {
    pub liquidity_buffer_bps: Option<u16>,
    pub instant_buffer_bps: Option<u16>,
    pub funding_threshold_normal_bps: Option<i32>,
    pub perf_fee_bps: Option<u16>,
    pub min_dwell_seconds: Option<u32>,
    pub max_swap_slippage_bps: Option<u16>,
    pub emergency_close_dd_bps: Option<u16>,
    pub deposit_cap_usdc: Option<u64>,
    pub authorized_keeper: Option<Pubkey>,
    pub min_request_shares: Option<u64>,
    pub max_pending_queue_usdc: Option<u64>,
    pub max_nav_change_bps_per_hour: Option<u16>,
    pub funding_max_staleness_seconds: Option<u32>,
    pub consecutive_dd_settles_required: Option<u8>,
    pub lst_depeg_bps: Option<u16>,
    pub max_position_base_lots: Option<u64>,
    /// Minimum Phoenix margin as bps of deployed capital. Bounds leverage.
    pub min_margin_bps: Option<u16>,
    /// Hurdle (bps/yr) below which no performance fee is charged.
    pub hurdle_apr_bps: Option<u16>,
    /// Size of one Phoenix base lot in lamports (SOL-PERP = 10_000_000).
    pub perp_base_lot_lamports: Option<u64>,
    /// Rebalance trigger: |delta| / effective NAV, bps. 0 disables.
    pub delta_band_bps: Option<u16>,
    /// Per-call rebalance order ceiling, base lots. 0 disables.
    pub max_rebalance_clip_lots: Option<u64>,
    /// Collateral/notional floor (bps) below which `reduce_position` is
    /// permissionless. 0 disables.
    pub hard_margin_floor_bps: Option<u16>,
    /// Mint rate-limit window, seconds. 0 disables the limit.
    pub mint_window_seconds: Option<u32>,
    /// USDC mintable per window. 0 disables the limit.
    pub mint_limit_per_window_usdc: Option<u64>,
}

// ─── Parameter bounds (audit M finding) ──────────────────────────────────────
// Funding thresholds: ±100% APR — wide enough for any real regime, narrow
// enough to catch typos / unit confusion.
const FUNDING_THRESHOLD_BPS_MIN: i32 = -10_000;
const FUNDING_THRESHOLD_BPS_MAX: i32 = 10_000;
// Emergency close drawdown: 1 bps – 99.99%. 0 would auto-trip on any noise.
const EMERGENCY_CLOSE_DD_BPS_MIN: u16 = 1;
const EMERGENCY_CLOSE_DD_BPS_MAX: u16 = 9_999;
// LST depeg: 1 bps – 50%. 0 would auto-pause on every settle.
const LST_DEPEG_BPS_MIN: u16 = 1;
const LST_DEPEG_BPS_MAX: u16 = 5_000;
// Perp-short OI concentration cap: 0 disables; otherwise up to 100% of OI.
// Min dwell: 30 days max. Prevents admin from freezing mode transitions.
const MIN_DWELL_SECONDS_MAX: u32 = 30 * 24 * 60 * 60;
// Funding signal staleness: 1 hour – 7 days.
const FUNDING_MAX_STALENESS_SECONDS_MIN: u32 = 60 * 60;
const FUNDING_MAX_STALENESS_SECONDS_MAX: u32 = 7 * 24 * 60 * 60;
// Delta band: 0 disables; otherwise 1 bps – 5%. A band above a few hundred bps
// is not a hedge, it is a suggestion.
const DELTA_BAND_BPS_MAX: u16 = 500;
// Permissionless-delever floor: 0 disables; otherwise 1 bps – 100%. Anything at
// or above 10_000 would make the path permanently open.
const HARD_MARGIN_FLOOR_BPS_MAX: u16 = 9_999;
// Mint rate-limit window: 1 minute – 30 days.
const MINT_WINDOW_SECONDS_MIN: u32 = 60;
const MINT_WINDOW_SECONDS_MAX: u32 = 30 * 24 * 60 * 60;

#[derive(Accounts)]
pub struct UpdateParams<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,

    pub admin: Signer<'info>,
}

pub fn update_params_handler(ctx: Context<UpdateParams>, args: UpdateParamsArgs) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    let now = Clock::get()?.unix_timestamp;

    // Settle the fee clock at the OLD parameters before touching anything that
    // feeds it. Both `perf_fee_bps` and `hurdle_apr_bps` are rates applied to an
    // elapsed period; changing one without accruing first applies the new rate
    // RETROACTIVELY to everything since `last_fee_accrual_ts`. Raising the
    // hurdle from 4% to 12% after a keeper outage would otherwise back-date the
    // 12% over the whole gap, and bumping `perf_fee_bps` would recharge gains
    // that were earned under the old rate.
    if args.perf_fee_bps.is_some() || args.hurdle_apr_bps.is_some() {
        vault.accrue_perf_fees(Clock::get()?.unix_timestamp);
    }

    if let Some(v) = args.liquidity_buffer_bps {
        require!(v <= 5_000, KsusdError::InvalidParams);
        vault.liquidity_buffer_bps = v;
    }
    if let Some(v) = args.instant_buffer_bps {
        vault.instant_buffer_bps = v;
    }
    // Cross-field, so it is checked once both have landed rather than inside
    // either arm — otherwise raising both in one call would fail or pass
    // depending purely on field order.
    require!(
        vault.instant_buffer_bps <= vault.liquidity_buffer_bps,
        KsusdError::InvalidParams
    );
    if let Some(v) = args.funding_threshold_normal_bps {
        require!(
            (FUNDING_THRESHOLD_BPS_MIN..=FUNDING_THRESHOLD_BPS_MAX).contains(&v),
            KsusdError::InvalidParams
        );
        vault.funding_threshold_normal_bps = v;
    }
    if let Some(v) = args.perf_fee_bps {
        require!(v <= 5_000, KsusdError::InvalidParams);
        vault.perf_fee_bps = v;
    }
    if let Some(v) = args.min_dwell_seconds {
        require!(v <= MIN_DWELL_SECONDS_MAX, KsusdError::InvalidParams);
        vault.min_dwell_seconds = v;
    }
    if let Some(v) = args.max_swap_slippage_bps {
        require!(v <= 1_000, KsusdError::InvalidParams);
        vault.max_swap_slippage_bps = v;
    }
    if let Some(v) = args.emergency_close_dd_bps {
        require!(
            (EMERGENCY_CLOSE_DD_BPS_MIN..=EMERGENCY_CLOSE_DD_BPS_MAX).contains(&v),
            KsusdError::InvalidParams
        );
        vault.emergency_close_dd_bps = v;
    }
    if let Some(v) = args.deposit_cap_usdc {
        vault.deposit_cap_usdc = v;
    }
    if let Some(v) = args.authorized_keeper {
        // Same invariant as `initialize`. Rotating the keeper must not be a way
        // to quietly collapse it back onto the admin key.
        require!(v != vault.admin, KsusdError::KeeperMustNotBeAdmin);
        vault.authorized_keeper = v;
    }
    if let Some(v) = args.min_request_shares {
        vault.min_request_shares = v;
    }
    if let Some(v) = args.max_pending_queue_usdc {
        vault.max_pending_queue_usdc = v;
    }
    if let Some(v) = args.max_nav_change_bps_per_hour {
        require!(v <= 10_000, KsusdError::InvalidParams);
        vault.max_nav_change_bps_per_hour = v;
    }
    if let Some(v) = args.funding_max_staleness_seconds {
        require!(
            (FUNDING_MAX_STALENESS_SECONDS_MIN..=FUNDING_MAX_STALENESS_SECONDS_MAX).contains(&v),
            KsusdError::InvalidParams
        );
        vault.funding_max_staleness_seconds = v;
    }
    if let Some(v) = args.consecutive_dd_settles_required {
        require!(v >= 1, KsusdError::InvalidParams);
        vault.consecutive_dd_settles_required = v;
    }
    if let Some(v) = args.lst_depeg_bps {
        require!(
            (LST_DEPEG_BPS_MIN..=LST_DEPEG_BPS_MAX).contains(&v),
            KsusdError::InvalidParams
        );
        vault.lst_depeg_bps = v;
    }
    if let Some(v) = args.max_position_base_lots {
        // 0 disables the absolute perp-size cap.
        vault.max_position_base_lots = v;
    }
    if let Some(v) = args.min_margin_bps {
        // 0 disables the leverage floor (parked-only vaults); otherwise the
        // same bounds as `initialize`. Unlike `authorized_keeper`, this is
        // bounded — an unbounded value here would silently re-open the
        // over-leverage hole the parameter exists to close.
        require!(v == 0 || (100..=10_000).contains(&v), KsusdError::InvalidParams);
        vault.min_margin_bps = v;
    }
    if let Some(v) = args.hurdle_apr_bps {
        // Same 20%/yr ceiling as `initialize`. Raising the hurdle only ever
        // reduces fees, but a units mistake here would silently zero them.
        require!(v <= 2_000, KsusdError::InvalidParams);
        vault.hurdle_apr_bps = v;
    }
    if let Some(v) = args.perp_base_lot_lamports {
        // 0.001 – 1 SOL per lot. Wide, but it catches a units slip, which is the
        // realistic failure here — the value is copied from a venue snapshot.
        require!(
            (1_000_000..=1_000_000_000).contains(&v),
            KsusdError::InvalidParams
        );
        vault.perp_base_lot_lamports = v;
    }
    if let Some(v) = args.delta_band_bps {
        // 0 disables rebalancing entirely — parked-only vaults have no delta.
        require!(v <= DELTA_BAND_BPS_MAX, KsusdError::InvalidParams);
        vault.delta_band_bps = v;
    }
    if let Some(v) = args.max_rebalance_clip_lots {
        // 0 disables the clip, letting a rebalance correct in one order.
        vault.max_rebalance_clip_lots = v;
    }
    if let Some(v) = args.hard_margin_floor_bps {
        // 0 disables the permissionless delever, leaving it keeper-only.
        require!(v <= HARD_MARGIN_FLOOR_BPS_MAX, KsusdError::InvalidParams);
        vault.hard_margin_floor_bps = v;
    }
    if let Some(v) = args.mint_window_seconds {
        require!(
            v == 0 || (MINT_WINDOW_SECONDS_MIN..=MINT_WINDOW_SECONDS_MAX).contains(&v),
            KsusdError::InvalidParams
        );
        vault.mint_window_seconds = v;
        // Reset the window rather than carrying a partial one across a length
        // change — otherwise shortening the window can leave `minted_in_window`
        // already past a limit it was never measured against, and mints stall
        // until the old period would have expired.
        vault.mint_window_start_ts = now;
        vault.minted_in_window_usdc = 0;
    }
    if let Some(v) = args.mint_limit_per_window_usdc {
        // 0 disables the flow cap. Same reset reasoning as the window above.
        vault.mint_limit_per_window_usdc = v;
        vault.mint_window_start_ts = now;
        vault.minted_in_window_usdc = 0;
    }

    emit!(ParamsUpdated {
        liquidity_buffer_bps: vault.liquidity_buffer_bps,
        instant_buffer_bps: vault.instant_buffer_bps,
        funding_threshold_normal_bps: vault.funding_threshold_normal_bps,
        perf_fee_bps: vault.perf_fee_bps,
        min_dwell_seconds: vault.min_dwell_seconds,
        max_swap_slippage_bps: vault.max_swap_slippage_bps,
        emergency_close_dd_bps: vault.emergency_close_dd_bps,
        deposit_cap_usdc: vault.deposit_cap_usdc,
        authorized_keeper: vault.authorized_keeper,
        min_request_shares: vault.min_request_shares,
        max_pending_queue_usdc: vault.max_pending_queue_usdc,
        max_nav_change_bps_per_hour: vault.max_nav_change_bps_per_hour,
        funding_max_staleness_seconds: vault.funding_max_staleness_seconds,
        consecutive_dd_settles_required: vault.consecutive_dd_settles_required,
        lst_depeg_bps: vault.lst_depeg_bps,
        max_position_base_lots: vault.max_position_base_lots,
        min_margin_bps: vault.min_margin_bps,
        hurdle_apr_bps: vault.hurdle_apr_bps,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct ParamsUpdated {
    pub liquidity_buffer_bps: u16,
    pub instant_buffer_bps: u16,
    pub funding_threshold_normal_bps: i32,
    pub perf_fee_bps: u16,
    pub min_dwell_seconds: u32,
    pub max_swap_slippage_bps: u16,
    pub emergency_close_dd_bps: u16,
    pub deposit_cap_usdc: u64,
    pub authorized_keeper: Pubkey,
    pub min_request_shares: u64,
    pub max_pending_queue_usdc: u64,
    pub max_nav_change_bps_per_hour: u16,
    pub funding_max_staleness_seconds: u32,
    pub consecutive_dd_settles_required: u8,
    pub lst_depeg_bps: u16,
    pub max_position_base_lots: u64,
    pub min_margin_bps: u16,
    pub hurdle_apr_bps: u16,
    pub timestamp: i64,
}

// ─────────────────────────────────────────────────────────────────────────────
// Two-step admin transfer
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct TransferAdmin<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    pub admin: Signer<'info>,
}

pub fn transfer_admin_handler(ctx: Context<TransferAdmin>, new_admin: Pubkey) -> Result<()> {
    // Refuse the proposal, not just the acceptance. Handing admin TO the keeper
    // collapses the hot/cold split exactly as setting the keeper to the admin
    // does, only from the other direction. Failing here means the mistake
    // surfaces while a human is still looking at the address they typed.
    require!(
        new_admin != ctx.accounts.vault.authorized_keeper,
        KsusdError::KeeperMustNotBeAdmin
    );
    ctx.accounts.vault.pending_admin = new_admin;
    msg!("Pending admin set to {}", new_admin);
    emit!(AdminTransferProposed {
        current_admin: ctx.accounts.admin.key(),
        pending_admin: new_admin,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct AdminTransferProposed {
    pub current_admin: Pubkey,
    pub pending_admin: Pubkey,
    pub timestamp: i64,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    pub new_admin: Signer<'info>,
}

pub fn accept_admin_handler(ctx: Context<AcceptAdmin>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(
        vault.pending_admin != Pubkey::default(),
        KsusdError::NoPendingAdmin
    );
    require!(
        vault.pending_admin == ctx.accounts.new_admin.key(),
        KsusdError::NotPendingAdmin
    );
    // Re-checked at the point of effect: the keeper can rotate between the
    // proposal and its acceptance, so a pair that was distinct when proposed is
    // not necessarily distinct now.
    require!(
        ctx.accounts.new_admin.key() != vault.authorized_keeper,
        KsusdError::KeeperMustNotBeAdmin
    );
    let previous_admin = vault.admin;
    vault.admin = ctx.accounts.new_admin.key();
    vault.pending_admin = Pubkey::default();
    msg!("Admin transfer accepted by {}", vault.admin);
    emit!(AdminTransferred {
        previous_admin,
        new_admin: vault.admin,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

#[event]
pub struct AdminTransferred {
    pub previous_admin: Pubkey,
    pub new_admin: Pubkey,
    pub timestamp: i64,
}

// ─────────────────────────────────────────────────────────────────────────────
// Collect performance fees (above HWM)
//
// Hardening vs original:
//   - Only allowed when position_mode == Idle (forces crystallization — no
//     fees on unrealized PnL).
//   - Fees paid out in USDC from vault main ATA → admin USDC ATA (no dilutive
//     share-mint that would distort the post-fee price).
//   - HWM bumped to current share price AFTER fee deduction so the next round
//     starts cleanly.
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct CollectFees<'info> {
    #[account(
        mut,
        seeds = [Vault::SEED],
        bump = vault.bump,
        has_one = admin @ KsusdError::Unauthorized,
        constraint = vault.position_mode == PositionMode::Idle @ KsusdError::PositionAlreadyOpen,
        constraint = !vault.paused @ KsusdError::Paused,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    /// Admin's USDC account — receives the admin share of the perf fee.
    #[account(
        mut,
        token::mint = vault.usdc_mint,
        token::authority = admin,
    )]
    pub admin_usdc_account: Box<Account<'info, TokenAccount>>,

    pub admin: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn collect_fees_handler(ctx: Context<CollectFees>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;

    // Crystallize any gains up to the current price, then pay out whatever has
    // accrued. Fees are accrued incrementally in `accrue_perf_fees` (called here
    // and on every price change), never recomputed as a single
    // (price − HWM) × total_shares product at collection time — that stale-HWM ×
    // grown-share-count form over-charged depositors who entered above the HWM
    // (audit finding F3). `pending_perf_fees_usdc` is already excluded from
    // `effective_nav`, so paying it out is share-price-neutral.
    vault.accrue_perf_fees(Clock::get()?.unix_timestamp);
    let perf_fee_usdc = vault.pending_perf_fees_usdc;
    if perf_fee_usdc == 0 {
        msg!("No accrued performance fees to collect");
        return Ok(());
    }

    // Liquidity check — only pay fees we actually have idle USDC for.
    require!(
        ctx.accounts.vault_usdc_account.amount >= perf_fee_usdc,
        KsusdError::InsufficientLiquidityBuffer
    );

    let bump = vault.bump;
    let signer_seeds: &[&[&[u8]]] = &[&[Vault::SEED, &[bump]]];

    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.vault_usdc_account.to_account_info(),
                to: ctx.accounts.admin_usdc_account.to_account_info(),
                authority: vault.to_account_info(),
            },
            signer_seeds,
        ),
        perf_fee_usdc,
    )?;

    // The accrued fee was already carved out of `effective_nav` via
    // `pending_perf_fees_usdc`, so zeroing it below leaves the net share price
    // exactly where it was: collection is price-neutral.
    vault.cached_nav_usdc = vault
        .cached_nav_usdc
        .checked_sub(perf_fee_usdc)
        .ok_or(KsusdError::MathOverflow)?;
    vault.pending_perf_fees_usdc = 0;

    // Step the HWM DOWN BY WHAT LEFT, rather than re-anchoring it to the current
    // price.
    //
    // Both forms agree when collection happens at a high (price == HWM): the price
    // falls by the per-share payout and so does the HWM, leaving them equal. They
    // diverge when collection happens in a DRAWDOWN, which is reachable because
    // `pending_perf_fees_usdc` survives a dip — it is only zeroed here.
    //
    // Re-anchoring to the current price in that case dropped the HWM to the bottom
    // of the dip and re-charged the whole recovery, so a holder paid twice on one
    // appreciation (measured: 20.0 USDC then 20.2 USDC per 1,000 on a 1.00 -> 1.10
    // -> 1.00 -> 1.10 path). That contradicts the documented guarantee that a dip
    // and recovery costs nothing on the recovery, and it rewarded an admin for
    // collecting at lows. Subtracting only the payout preserves the gap, so the
    // recovery is free and the hurdle's accumulated benchmark survives collection.
    let payout_per_share_1e9 = if vault.total_shares == 0 {
        0
    } else {
        ((perf_fee_usdc as u128)
            .checked_mul(1_000_000_000)
            .ok_or(KsusdError::MathOverflow)?
            / vault.total_shares as u128)
            .min(u64::MAX as u128) as u64
    };
    vault.hwm_share_price_1e9 = vault
        .hwm_share_price_1e9
        .saturating_sub(payout_per_share_1e9);
    let new_price = vault.gross_share_price_1e9();
    if new_price > vault.peak_share_price_1e9 {
        vault.peak_share_price_1e9 = new_price;
    }

    msg!("Fees collected: perf_fee_usdc={}, new_HWM={}", perf_fee_usdc, new_price);

    emit!(FeesCollected {
        perf_fee_usdc,
        new_hwm_share_price_1e9: new_price,
        timestamp: Clock::get()?.unix_timestamp,
    });

    Ok(())
}

#[event]
pub struct FeesCollected {
    pub perf_fee_usdc: u64,
    pub new_hwm_share_price_1e9: u64,
    pub timestamp: i64,
}
