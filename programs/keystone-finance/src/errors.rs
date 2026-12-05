use anchor_lang::prelude::*;

#[error_code]
pub enum KsusdError {
    #[msg("Unauthorized: admin signature required")]
    Unauthorized,

    #[msg("Vault is paused")]
    Paused,

    #[msg("Math overflow in calculation")]
    MathOverflow,

    #[msg("Invalid configuration parameters")]
    InvalidParams,

    // ─── Deposit / withdraw ──────────────────────────────────────────────────
    #[msg("Deposit amount is zero")]
    ZeroDeposit,

    #[msg("Deposit would exceed the vault's deposit cap")]
    DepositCapExceeded,

    #[msg("Insufficient ksUSD shares for redemption")]
    InsufficientShares,

    #[msg("Insufficient idle USDC to fulfill instant withdrawal; use request_withdrawal instead")]
    InsufficientLiquidityBuffer,

    #[msg("Slippage exceeds maximum allowed")]
    SlippageExceeded,

    // ─── Position state ──────────────────────────────────────────────────────
    #[msg("A position is already open; cannot open another")]
    PositionAlreadyOpen,

    #[msg("No active position to operate on")]
    PositionNotOpen,

    #[msg("Smoothed funding rate is outside the threshold band for the requested mode")]
    FundingThresholdNotMet,

    #[msg("Min dwell time not yet elapsed since last mode change")]
    MinDwellNotElapsed,

    // ─── External venue ──────────────────────────────────────────────────────
    #[msg("Kamino CPI failed")]
    KaminoCpiFailed,

    #[msg("Phoenix CPI failed")]
    PhoenixCpiFailed,

    #[msg("Ember CPI failed")]
    EmberCpiFailed,

    #[msg("Jupiter swap CPI failed")]
    JupiterSwapFailed,

    #[msg("Invalid token mint provided")]
    InvalidMint,

    // ─── Oracle ──────────────────────────────────────────────────────────────
    #[msg("Oracle price is stale or unavailable")]
    StaleOracle,

    #[msg("Oracle confidence interval too wide")]
    OracleConfidenceExceeded,

    // ─── Risk ────────────────────────────────────────────────────────────────
    #[msg("NAV has dropped beyond the emergency-close drawdown threshold")]
    EmergencyDrawdown,

    #[msg("LST price has deviated beyond the depeg threshold")]
    LstDepeg,

    // ─── Withdrawal queue ────────────────────────────────────────────────────
    #[msg("Withdrawal request has already been processed")]
    WithdrawalAlreadyProcessed,

    #[msg("Withdrawal request belongs to a different user")]
    WithdrawalUserMismatch,

    #[msg("Queued requests must be processed strictly in FIFO order")]
    WithdrawalNotNextInQueue,

    #[msg("Requested shares below minimum withdrawal size")]
    BelowMinRequestShares,

    #[msg("Withdrawal queue would exceed configured max pending size")]
    QueueCapExceeded,

    // ─── NAV attestation ─────────────────────────────────────────────────────
    #[msg("Attested NAV change exceeds the per-hour cap")]
    NavChangeExceedsCap,

    #[msg("NAV stale — settle / attest_nav required before this operation")]
    NavStale,

    // ─── EMA staleness ───────────────────────────────────────────────────────
    #[msg("Funding-rate signal stale; settle must run before opening positions")]
    FundingSignalStale,

    // ─── Drawdown latency ────────────────────────────────────────────────────
    #[msg("Drawdown trigger requires N consecutive settles below threshold")]
    DrawdownTriggerLatent,

    // ─── Lending ─────────────────────────────────────────────────────────────
    #[msg("Lending venue not initialized (call enable_lending first)")]
    LendingNotEnabled,

    #[msg("Lending would breach the liquidity buffer target")]
    LendingBreachesBuffer,

    // ─── Wind-down / pending admin ───────────────────────────────────────────
    #[msg("Vault is in wind-down mode; new positions / deposits disabled")]
    WindDownActive,

    #[msg("No pending admin to accept")]
    NoPendingAdmin,

    #[msg("Signer is not the pending admin")]
    NotPendingAdmin,

    // ─── Bootstrap / sanity ──────────────────────────────────────────────────
    #[msg("Vault residual USDC must be cleared before first deposit")]
    BootstrapResidualUsdc,

    #[msg("Funding rate sanity check failed (absurd value reported by the venue)")]
    FundingRateInsane,

    // ─── Phoenix venue health (circuit breaker) ──────────────────────────────
    #[msg("Phoenix SOL-PERP market is not active (halted / settlement / delisted)")]
    PhoenixMarketNotActive,

    #[msg("Perp short exceeds max_position_base_lots (absolute single-venue size cap)")]
    PerpShortExceedsSizeCap,

    #[msg("Posted margin is below min_margin_bps of the deployed capital (leverage too high)")]
    MarginBelowMinimum,

    #[msg("Total posted margin would exceed the venue-exposure ceiling (half of effective NAV)")]
    MarginExceedsCap,

    #[msg("Perp order filled for less than the requested size — the hedge would be short of the spot leg")]
    PerpFillIncomplete,

    #[msg("Delta is inside the rebalance band — nothing to correct")]
    DeltaWithinBand,

    #[msg("Rebalancing is disabled: delta_band_bps or perp_base_lot_lamports is unset")]
    RebalanceDisabled,

    #[msg("Rebalance would move the position the wrong way")]
    RebalanceWrongDirection,

    #[msg("Margin health is above the floor — the permissionless delever is not open")]
    MarginAboveFloor,

    #[msg("Deposit exceeds the mint rate limit for the current window")]
    MintRateLimited,

    #[msg("Attested NAV disagrees with the position the venue actually shows")]
    NavDisagreesWithVenue,

    #[msg("authorized_keeper must not be the admin: the keeper key runs hot")]
    KeeperMustNotBeAdmin,

    #[msg("Unlend from Kamino before winding down: claim_wind_down pays from the vault USDC ATA, and only the keeper can unlend")]
    WindDownRequiresUnlent,

    #[msg("Perp short does not match the jitoSOL spot leg at the redemption rate")]
    HedgeSizeMismatch,
}
