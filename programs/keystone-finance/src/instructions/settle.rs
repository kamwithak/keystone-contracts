//! Settle — permissionless crank that:
//! 1. Updates the smoothed (EMA, τ ≈ 7d) funding signal used by `open_position`
//!    from a keeper-supplied current funding APR. Phoenix funding is derived
//!    from off-chain CEX feeds (Binance/Coinbase/Hyperliquid/Bybit), so the
//!    keeper reads it and passes it in; the EMA + sanity bound live on-chain.
//! 2. Refreshes timestamps, updates the peak share price, and increments the
//!    consecutive-drawdown counter for `emergency_close` gating.
//! 3. Runs the jitoSOL depeg guard (oracle-derived); auto-pauses on a depeg.
//! 4. Partial on-chain NAV refresh: idle USDC + lent cost-basis.
//!    Position-side NAV (jitoSOL × oracle + Phoenix margin/PnL) comes from
//!    `attest_nav`. Idle-mode vaults get accurate NAV from settle alone.

use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};
use crate::utils::oracle;

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut, seeds = [Vault::SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,

    // ─── NAV refresh inputs (read-only) ───────────────────────────────────────
    #[account(
        token::mint = vault.usdc_mint,
        token::authority = vault,
        address = anchor_spl::associated_token::get_associated_token_address(&vault.key(), &vault.usdc_mint) @ KsusdError::InvalidParams,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    // ─── Oracles for depeg guard ──────────────────────────────────────────────
    /// CHECK: Pyth SOL/USD — pinned via vault state.
    #[account(address = vault.sol_oracle @ KsusdError::InvalidParams)]
    pub sol_oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth jitoSOL/USD — pinned via vault state.
    #[account(address = vault.jitosol_oracle @ KsusdError::InvalidParams)]
    pub jitosol_oracle: UncheckedAccount<'info>,
    /// CHECK: Jito stake pool — pinned via vault state, address re-checked on read.
    #[account(address = vault.jito_stake_pool @ KsusdError::InvalidParams)]
    pub jito_stake_pool: UncheckedAccount<'info>,


    /// Permissionless.
    pub cranker: Signer<'info>,
}

// ±500% APR — wider than any real SOL-PERP funding regime, tight enough to
// reject a garbage value. Tightened from ±1000% (audit finding F6). Only the
// authorized keeper's value is ever applied to the EMA (see handler).
const FUNDING_APR_SANITY_BPS: i32 = 50_000;

/// How long a position-mode vault may go without a fresh `attest_nav` before
/// `settle` auto-pauses it.
///
/// Deliberately ABOVE the 30-minute user-facing bound in `deposit` /
/// `request_withdrawal` / `withdraw_instant`: a merely-late attestation should
/// surface as `NavStale` on those paths, not latch a pause. Two hours means a
/// genuinely dead attester is caught within the hour after that, while a keeper
/// that misses a few ticks recovers on its own.
const NAV_ATTESTER_STALL_SECONDS: i64 = 7_200; // 2 hours

/// Has the NAV attester stopped feeding a position-mode vault?
///
/// Pure so it can be tested without a `Clock` or accounts — same shape as
/// `oracle::is_depegged` (finding G3), where extracting the decision was what
/// made the bug visible.
///
/// Only `Normal` counts. `Idle` and `WindDown` get their NAV from settle's own
/// branch below, so they can never stall this way.
pub fn nav_attester_stalled(
    mode: PositionMode,
    now: i64,
    last_nav_attest_ts: i64,
    bound_seconds: i64,
) -> bool {
    if !matches!(mode, PositionMode::Normal) {
        return false;
    }
    // `initialize` always stamps this, so 0 means uninitialized state rather
    // than "never attested". Don't pause on it — pausing a vault that was never
    // live would be a denial of service via a permissionless crank.
    if last_nav_attest_ts == 0 {
        return false;
    }
    now.saturating_sub(last_nav_attest_ts) > bound_seconds
}

pub fn handler(ctx: Context<Settle>, funding_apr_bps_now: i32) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;

    // NOTE: deliberately NOT gated on `phoenix_initialized`.
    //
    // Nothing in this instruction touches Phoenix — the NAV branch reads idle
    // USDC and the Kamino cost basis, and the depeg guard
    // reads the two oracles. Requiring Phoenix here bricked any vault that had
    // not run `enable_phoenix` yet — a fork, a devnet bootstrap, or mainnet in
    // the window between `initialize` and it: every settle reverted, and since
    // settle is the ONLY writer of `last_nav_attest_ts` while Idle, all
    // deposits and withdrawals started failing with `NavStale` 30 minutes after
    // initialization. Position-side state is already gated on `position_mode`,
    // and `open_position` separately requires `phoenix_initialized`, so a
    // position cannot exist without it.
    require!(ctx.accounts.vault.oracles_initialized, KsusdError::InvalidParams);

    // 1. Funding EMA update. The crank itself is permissionless (anyone can keep
    //    NAV / the depeg guard fresh), but the funding value drives the on-chain
    //    entry gate `open_position` reads, so ONLY the authorized keeper's value
    //    is ever applied — otherwise anyone could steer the EMA (and the very
    //    first call could seed it outright) to force or block basis entry
    //    (audit finding F6). Non-keeper crankers fall through to the NAV refresh.
    let is_keeper = ctx
        .accounts
        .vault
        .is_authorized_keeper(&ctx.accounts.cranker.key());
    if is_keeper {
        if funding_apr_bps_now.abs() <= FUNDING_APR_SANITY_BPS {
            let vault = &mut ctx.accounts.vault;
            if vault.funding_smooth_last_ts == 0 {
                vault.funding_apr_smoothed_bps = funding_apr_bps_now;
            } else {
                let elapsed = now.saturating_sub(vault.funding_smooth_last_ts).max(0) as i128;
                const TAU_SECONDS: i128 = 604_800; // 7 days
                let denom = elapsed.checked_add(TAU_SECONDS).ok_or(KsusdError::MathOverflow)?.max(1);
                let prev = vault.funding_apr_smoothed_bps as i128;
                let diff = (funding_apr_bps_now as i128).checked_sub(prev).ok_or(KsusdError::MathOverflow)?;
                let delta = diff.checked_mul(elapsed).ok_or(KsusdError::MathOverflow)?
                    .checked_div(denom).ok_or(KsusdError::MathOverflow)?;
                let new_smoothed = prev.checked_add(delta).ok_or(KsusdError::MathOverflow)?;
                vault.funding_apr_smoothed_bps = new_smoothed.clamp(i32::MIN as i128, i32::MAX as i128) as i32;
            }
            vault.funding_smooth_last_ts = now;
        } else {
            msg!("settle: funding APR {} exceeds sanity bound — skipping EMA update", funding_apr_bps_now);
            let vault = &mut ctx.accounts.vault;
            if vault.funding_smooth_last_ts == 0 {
                vault.funding_smooth_last_ts = now;
            }
        }
    } else {
        msg!("settle: non-keeper crank — funding EMA left unchanged");
    }

    // 2. jitoSOL depeg guard. Only a GENUINE depeg auto-pauses (bail with Ok so
    //    the `paused = true` write commits). If the oracle is merely unreadable
    //    (stale / wide confidence — routine in volatility), do NOT pause: since
    //    `settle` is permissionless, latching a global pause on transient oracle
    //    noise would let anyone halt deposits + instant withdrawals (audit
    //    finding F5). Skip the guard for this crank and continue the NAV refresh.
    let depeg_bps = ctx.accounts.vault.lst_depeg_bps;
    match oracle::check_jitosol_depeg(
        &ctx.accounts.jitosol_oracle.to_account_info(),
        &ctx.accounts.sol_oracle.to_account_info(),
        &ctx.accounts.jito_stake_pool.to_account_info(),
        depeg_bps,
    ) {
        Ok(true) => {
            let vault = &mut ctx.accounts.vault;
            vault.paused = true;
            vault.last_settle_ts = now;
            msg!("settle: jitoSOL DEPEG detected — vault auto-paused");
            emit!(DepegAutoPaused { timestamp: now });
            return Ok(());
        }
        Ok(false) => {}
        Err(_) => {
            msg!("settle: jitoSOL/SOL oracle unreadable — depeg guard skipped this crank");
        }
    }

    // 3. Partial NAV refresh: idle + lent cost-basis. Position-side NAV
    //    (jitoSOL × oracle + Phoenix margin) comes from `attest_nav`.
    let position_mode = ctx.accounts.vault.position_mode;
    {
        let idle = ctx.accounts.vault_usdc_account.amount;
        let lent_idle = ctx.accounts.vault.usdc_lent_kamino;

        if matches!(position_mode, PositionMode::Idle | PositionMode::WindDown) {
            let new_nav = (idle as u128)
                .saturating_add(lent_idle as u128)
                .min(u64::MAX as u128) as u64;
            ctx.accounts.vault.cached_nav_usdc = new_nav;
            ctx.accounts.vault.last_nav_attest_ts = now;
            msg!("settle: NAV refreshed (idle/wind-down) = {}", new_nav);
        } else {
            msg!("settle: position active; cached_nav unchanged (attest_nav owns it)");

            // LIVENESS BACKSTOP. Note what the branch above does NOT do here:
            // stamp `last_nav_attest_ts`. That is correct — `attest_nav` owns
            // NAV while a position is open, and marking a NAV fresh when the
            // position-side value is unknown would let users transact at a
            // stale mark (the exact drain M1 closed on the paused path).
            //
            // But it makes `attest_nav` the ONLY thing keeping the vault usable,
            // and nothing on-chain forces the keeper to call it. If it stops:
            //
            //   - 30 min later `deposit`, `request_withdrawal` AND
            //     `withdraw_instant` all revert `NavStale` — every user path,
            //     including the buffer exit the docs promise always stays open.
            //   - `cached_nav_usdc` is frozen, so the share price stops moving,
            //     so `emergency_close`'s drawdown trigger can never arm. The
            //     automatic breaker is dead in exactly the mode that carries
            //     perp risk.
            //
            // The vault goes quiet instead of failing loudly. That is finding
            // F9 (Critical, liveness) again with the modes swapped — there a
            // parked-only vault bricked itself because settle was the sole
            // writer of this timestamp and reverted.
            //
            // Auto-pausing does not restore user liveness by itself. What it
            // does is unlock recovery: `emergency_close` only requires a fresh
            // NAV on its `dd_tripped && !paused` branch, so once paused, the
            // permissionless close can unwind to Idle even with NAV stale. The
            // Idle branch above then refreshes NAV and stamps the timestamp,
            // and users can exit again. Pause is the key that opens that door.
            //
            // Same commit-and-return shape as the depeg guard so the `paused`
            // write survives.
            let mode = ctx.accounts.vault.position_mode;
            let last_attest = ctx.accounts.vault.last_nav_attest_ts;
            if !ctx.accounts.vault.paused
                && nav_attester_stalled(mode, now, last_attest, NAV_ATTESTER_STALL_SECONDS)
            {
                let stalled_for = now.saturating_sub(last_attest);
                let vault = &mut ctx.accounts.vault;
                vault.paused = true;
                vault.last_settle_ts = now;
                msg!(
                    "settle: attest_nav stalled {}s in Normal mode — vault auto-paused",
                    stalled_for
                );
                emit!(NavAttesterStalled {
                    last_nav_attest_ts: last_attest,
                    stalled_seconds: stalled_for,
                    timestamp: now,
                });
                return Ok(());
            }
        }
    }

    // 4. Timestamps + perf-fee accrual + peak + drawdown counter.
    let vault = &mut ctx.accounts.vault;
    vault.last_settle_ts = now;

    // Crystallize perf fees on the refreshed NAV before reading the price for the
    // peak / drawdown checks, so the HWM stays caught up between deposits (F3).
    vault.accrue_perf_fees(now);

    let current_price = vault.share_price_1e9();
    if current_price > vault.peak_share_price_1e9 {
        vault.peak_share_price_1e9 = current_price;
    }
    if vault.peak_share_price_1e9 > 0 {
        let peak = vault.peak_share_price_1e9 as u128;
        let down = peak.saturating_sub(current_price.min(vault.peak_share_price_1e9) as u128);
        let drawdown_bps = down
            .checked_mul(10_000)
            .and_then(|x| x.checked_div(peak.max(1)))
            .unwrap_or(0);
        if drawdown_bps >= vault.emergency_close_dd_bps as u128 {
            vault.consecutive_dd_settles_observed =
                vault.consecutive_dd_settles_observed.saturating_add(1);
            msg!("WARNING: drawdown {}bps exceeds threshold (consecutive={})",
                drawdown_bps, vault.consecutive_dd_settles_observed);
        } else {
            vault.consecutive_dd_settles_observed = 0;
        }
    }

    Ok(())
}

/// Emitted when the jitoSOL/SOL depeg guard trips and auto-pauses the vault.
#[event]
pub struct DepegAutoPaused {
    pub timestamp: i64,
}

/// Emitted when a Normal-mode vault is auto-paused because `attest_nav` stopped
/// feeding it. Page on this: it means the keeper's NAV duty is down and the
/// vault is one permissionless `emergency_close` away from unwinding to Idle.
#[event]
pub struct NavAttesterStalled {
    pub last_nav_attest_ts: i64,
    pub stalled_seconds: i64,
    pub timestamp: i64,
}

#[cfg(test)]
mod nav_attester_tests {
    use super::*;

    /// The user-facing bound in deposit / request_withdrawal / withdraw_instant.
    const USER_STALENESS: i64 = 30 * 60;
    const BOUND: i64 = NAV_ATTESTER_STALL_SECONDS;
    const T0: i64 = 1_800_000_000;

    #[test]
    fn idle_never_stalls_this_way() {
        // settle's own branch refreshes NAV when Idle, so a stale timestamp
        // there is impossible — and pausing on it would brick the parked-only
        // launch posture all over again (finding F9).
        assert!(!nav_attester_stalled(
            PositionMode::Idle,
            T0 + 10 * BOUND,
            T0,
            BOUND
        ));
    }

    #[test]
    fn wind_down_never_stalls_this_way() {
        // WindDown also refreshes via settle, and claim_wind_down is the exit.
        assert!(!nav_attester_stalled(
            PositionMode::WindDown,
            T0 + 10 * BOUND,
            T0,
            BOUND
        ));
    }

    #[test]
    fn normal_mode_stalls_once_past_the_bound() {
        assert!(!nav_attester_stalled(PositionMode::Normal, T0 + BOUND, T0, BOUND));
        assert!(nav_attester_stalled(PositionMode::Normal, T0 + BOUND + 1, T0, BOUND));
    }

    #[test]
    fn a_merely_late_attestation_does_not_pause() {
        // The gap that matters: past the 30-minute user bound (so deposits and
        // withdrawals are already reverting NavStale) but well inside the pause
        // bound. A keeper that misses a few ticks must recover on its own
        // rather than latch a pause.
        let late = T0 + USER_STALENESS + 60;
        assert!(nav_attester_stalled(PositionMode::Normal, late, T0, BOUND) == false);
        assert!(BOUND > USER_STALENESS, "pause bound must sit above the user bound");
    }

    #[test]
    fn an_uninitialized_timestamp_does_not_pause() {
        // 0 means uninitialized state, not "never attested" — initialize always
        // stamps it. settle is permissionless, so pausing on 0 would hand
        // anyone a denial of service against a vault that was never live.
        assert!(!nav_attester_stalled(PositionMode::Normal, T0, 0, BOUND));
    }

    #[test]
    fn a_clock_regression_does_not_pause() {
        // saturating_sub floors at 0, so an attestation stamped in the future
        // reads as fresh rather than wrapping into a huge positive gap.
        assert!(!nav_attester_stalled(
            PositionMode::Normal,
            T0,
            T0 + 10 * BOUND,
            BOUND
        ));
    }
}
