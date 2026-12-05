use anchor_lang::prelude::*;

/// Divisor bounding total posted Phoenix margin against effective NAV — see
/// [`Vault::margin_cap_usdc`]. Lives here rather than in `add_margin` because
/// two instructions enforce the same ceiling and they must not drift apart.
pub const MAX_MARGIN_FRACTION_OF_NAV: u64 = 2; // margin <= effective_nav / 2

/// Position mode the vault is currently in.
#[repr(u8)]
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum PositionMode {
    /// No active perp position. Capital sits in vault USDC.
    Idle = 0,
    /// Normal basis: jitoSOL held unlevered as the spot leg + short SOL-PERP on
    /// Phoenix at 1x notional, margined by USDC posted via Ember.
    Normal = 1,
    /// Wind-down: deposits permanently blocked, shareholders claim pro-rata USDC
    /// via `claim_wind_down`. Set by admin when the strategy is permanently broken.
    /// (Value 2 is retired — it was the removed Reverse mode.)
    WindDown = 3,
}

impl Default for PositionMode {
    fn default() -> Self {
        Self::Idle
    }
}

/// The ksUSD vault — single state struct.
#[account]
#[derive(InitSpace)]
pub struct Vault {
    // ─── Identity ────────────────────────────────────────────────────────────
    pub admin: Pubkey,
    /// Pending admin (two-step transfer). Pubkey::default() = no pending.
    pub pending_admin: Pubkey,
    pub bump: u8,
    pub _padding_0: [u8; 7],

    // ─── Token mints ─────────────────────────────────────────────────────────
    pub usdc_mint: Pubkey,
    pub jitosol_mint: Pubkey,
    pub ksusd_mint: Pubkey,

    // ─── Phoenix (Ember) integration ─────────────────────────────────────────
    /// The vault's Phoenix cross-margin trader account PDA (authority = vault).
    /// Registered + capability-enabled off-chain via the Rise SDK; pinned here.
    pub phoenix_trader: Pubkey,
    /// SOL-PERP orderbook (market) account on Phoenix.
    pub phoenix_market: Pubkey,
    /// Phoenix global configuration account.
    pub phoenix_global_config: Pubkey,
    /// Ember canonical collateral mint (USDC is wrapped 1:1 into this for Phoenix).
    pub canonical_mint: Pubkey,
    /// Vault's canonical-token ATA (Phoenix margin token). Pinned at enable.
    pub phoenix_canonical_ata: Pubkey,
    /// SOL-PERP asset id in the perp_asset_map (for reading the signed position).
    pub phoenix_perp_asset_id: u64,
    pub phoenix_initialized: bool,
    pub _padding_1: [u8; 7],

    // ─── Lending venue (Kamino) ──────────────────────────────────────────────
    /// Kamino USDC reserve we lend idle USDC into.
    pub kamino_lend_reserve: Pubkey,
    /// Vault's cToken ATA for the Kamino lending venue.
    pub vault_lend_collateral_ata: Pubkey,
    pub kamino_lending_initialized: bool,
    pub _padding_lend: [u8; 7],
    /// USDC base units deposited at Kamino from the vault's main USDC ATA.
    pub usdc_lent_kamino: u64,

    // ─── Oracles (Pyth pull-oracle accounts; admin-set) ──────────────────────
    /// Pyth SOL/USD account. Used for fill-price assertion + NAV computation.
    pub sol_oracle: Pubkey,
    /// Pyth jitoSOL/USD account. MARKET price — used for NAV and as the
    /// numerator of the depeg check.
    pub jitosol_oracle: Pubkey,
    /// Pyth jitoSOL/SOL **redemption-rate** account (`Crypto.JITOSOL/SOL.RR`).
    /// The depeg baseline. Required because jitoSOL appreciates against SOL, so
    /// a fixed 1.0 baseline makes the threshold meaningless (see
    /// `oracle::check_jitosol_depeg`).
    pub jito_stake_pool: Pubkey,
    pub oracles_initialized: bool,
    pub _padding_oracles: [u8; 7],

    // ─── NAV & share accounting (USDC base units, 6 decimals) ────────────────
    pub total_shares: u64,
    pub cached_nav_usdc: u64,
    pub last_settle_ts: i64,
    pub last_nav_attest_ts: i64,

    // ─── Performance fee accounting ──────────────────────────────────────────
    /// High-water-mark share price (1e9 scale). Anchor for perf-fee accrual.
    pub hwm_share_price_1e9: u64,
    /// Peak share price ever observed (1e9 scale). Anchor for drawdown guard.
    pub peak_share_price_1e9: u64,
    /// Accrued-but-uncollected performance fees, USDC base units. Crystallized
    /// on every price change via `accrue_perf_fees` and excluded from
    /// `effective_nav` (so the share price is net of fees owed). `collect_fees`
    /// pays this out and zeroes it.
    pub pending_perf_fees_usdc: u64,

    // ─── Position state ──────────────────────────────────────────────────────
    pub position_mode: PositionMode,
    pub _padding_3: [u8; 7],
    /// Signed Phoenix base-lot position (negative = short SOL-PERP).
    pub position_base_amount: i64,
    /// USDC base units currently posted as Phoenix margin (via Ember).
    pub usdc_margin_posted: u64,
    pub last_mode_change_ts: i64,

    // ─── Withdrawal queue ────────────────────────────────────────────────────
    pub queue_next_id: u64,
    pub queue_processed_through: u64,
    pub queue_pending_usdc: u64,

    // ─── Configurable parameters ─────────────────────────────────────────────
    /// Total redemption buffer, bps of effective NAV. Satisfied by idle USDC
    /// **plus** USDC lent to Kamino — see `instant_buffer_bps` for why those
    /// are not the same thing.
    pub liquidity_buffer_bps: u16,
    /// Raw-USDC floor, bps of effective NAV. The slice of the buffer that must
    /// stay unlent so `withdraw_instant` can pay without a Kamino CPI.
    ///
    /// The buffer used to be held entirely as raw USDC, which meant ~10% of NAV
    /// earned nothing in both modes — a drag the backtest never modelled,
    /// because it splits NAV two ways (margin / basis) with no buffer leg at
    /// all. Kamino cTokens redeem on demand, so the buffer can earn the lending
    /// rate and still back redemption; only the instant tranche needs to be raw.
    ///
    /// Splitting it here rather than adding an unlend CPI to `withdraw_instant`
    /// is deliberate: it keeps Kamino's liquidity and pause state off the
    /// hottest user-facing instruction, and keeps that instruction's account
    /// list unchanged. Redemptions past the raw tranche fall to the existing
    /// queue, which is already the documented behaviour.
    ///
    /// Invariant: `instant_buffer_bps <= liquidity_buffer_bps`.
    pub instant_buffer_bps: u16,
    pub funding_threshold_normal_bps: i32,
    pub perf_fee_bps: u16,
    pub min_dwell_seconds: u32,
    pub max_swap_slippage_bps: u16,
    pub emergency_close_dd_bps: u16,
    /// Deposit cap, USDC base units. Convention:
    ///   `u64::MAX` → uncapped (default); 0 → paused; otherwise hard cap.
    pub deposit_cap_usdc: u64,
    pub min_request_shares: u64,
    pub max_pending_queue_usdc: u64,
    pub max_nav_change_bps_per_hour: u16,
    pub funding_max_staleness_seconds: u32,
    pub consecutive_dd_settles_required: u8,
    pub consecutive_dd_settles_observed: u8,
    /// jitoSOL/SOL ratio depeg threshold (bps below 1.0 SOL). e.g., 500 = 5%.
    /// When oracle-derived `jitoSOL_price / SOL_price < 1.0 − threshold`,
    /// `settle` flags `LstDepeg` and auto-pauses.
    pub lst_depeg_bps: u16,
    pub _padding_params: [u8; 4],

    // ─── Risk flags ──────────────────────────────────────────────────────────
    pub paused: bool,
    pub _padding_4: [u8; 7],

    // ─── Authorized keeper ───────────────────────────────────────────────────
    /// Keeper allowed to call `attest_nav`, `open_position`, `close_position`,
    /// `lend_idle_usdc`, `unlend_usdc`. When set to `Pubkey::default()` the
    /// vault is **keeper-frozen** — no signer can crank these instructions
    /// until admin sets a real keeper via `update_params`. This is the
    /// post-init state and also serves as an emergency-freeze primitive.
    pub authorized_keeper: Pubkey,

    // ─── Smoothed funding signal ─────────────────────────────────────────────
    pub funding_apr_smoothed_bps: i32,
    pub _padding_5: [u8; 4],
    pub funding_smooth_last_ts: i64,

    // ─── Perp-short concentration cap (single-venue mitigation) ──────────────
    /// Absolute cap on the perp short size (base lots) a single `open_position`
    /// may establish. `0` = disabled. Layout-free single-venue concentration
    /// guard enforced in `open_position` for v1.
    pub max_position_base_lots: u64,

    /// Minimum Phoenix margin as bps of the capital deployed by a single
    /// `open_position` — i.e. `margin_usdc >= usdc_amount * min_margin_bps / 1e4`.
    ///
    /// Bounds LEVERAGE, which `max_position_base_lots` does not: that caps
    /// absolute size, but nothing previously tied `margin_usdc` to anything
    /// except `margin_usdc <= usdc_amount`, so a buggy or compromised keeper
    /// could post token margin against a full-size short.
    ///
    /// The design deploys `usdc_amount`, of which `usdc_amount - margin_usdc`
    /// buys the unlevered jitoSOL spot leg and the short is sized delta-neutral
    /// against it. Notional therefore tracks the spot leg, and effective
    /// leverage is `(usdc_amount - margin_usdc) / margin_usdc`. So this single
    /// ratio bounds leverage without the program needing Phoenix's lot size:
    ///   900 bps (9%)  -> <= ~10.1x   (the v1 target)
    ///   1000 bps (10%) -> <= 9x
    ///
    /// `0` = disabled (pre-Phoenix vaults). Set it before enabling the perp leg.
    ///
    /// Residual, deliberately not closed here: this bounds margin against
    /// deployed capital, not against the short's size. Binding those two
    /// requires the market's base-lot size, which the program does not read.
    /// `max_position_base_lots` is the backstop for over-sizing.
    pub min_margin_bps: u16,

    /// Hurdle rate (bps/yr) the vault must beat before any performance fee is
    /// charged. `0` = no hurdle (fee on every gain above the HWM).
    ///
    /// Without this the 20% fee applies to the PARKED leg too — so a vault
    /// sitting in USDC lending charges 20% for earning what a savings account
    /// earns, and the holder nets ~70bps LESS than simply depositing the USDC
    /// themselves. A hurdle set at the lending benchmark makes the fee a fee on
    /// alpha rather than on beta.
    ///
    /// Implemented as a benchmark that ratchets `hwm_share_price_1e9` forward
    /// with elapsed time, so the fee is charged only on the excess over it.
    pub hurdle_apr_bps: u16,

    /// Unix seconds of the last `accrue_perf_fees` call. Drives the hurdle
    /// ratchet; independent of `last_settle_ts` because fees also accrue on
    /// deposit, attest_nav and collect_fees.
    pub last_fee_accrual_ts: i64,

    // ─── Delta management ────────────────────────────────────────────────────
    /// Size of one Phoenix base lot, in LAMPORTS. SOL-PERP is 0.01 SOL, so
    /// 10_000_000.
    ///
    /// Named in lamports rather than "1e9 scale" for a mundane but real reason:
    /// Anchor's IDL camelCase turns a trailing `_1e9` into `1E9`, so the TS
    /// client silently looks for a field the caller never sets and the program
    /// rejects the whole args struct with `InstructionDidNotDeserialize`. A
    /// digit-letter boundary in a field name is a trap; lamports is the
    /// idiomatic unit anyway.
    ///
    /// Venue metadata the program cannot read for itself — Phoenix publishes
    /// `baseLotsDecimals` in its REST snapshot, not at a known offset in an
    /// account we already load. Admin-set, and the reason it has to exist:
    /// without it the program cannot convert a jitoSOL balance into a lot count,
    /// so it could not compute the hedge target itself and would have to trust
    /// whatever size the keeper asked for.
    ///
    /// A wrong value here mis-sizes the target, but the damage is bounded twice
    /// over: the delta band rejects a target that has not moved enough, and
    /// `max_rebalance_clip_lots` caps how far any single order can act on a
    /// target that has moved absurdly.
    pub perp_base_lot_lamports: u64,

    /// Rebalance trigger: `|delta| / effective_nav`, in bps. `0` = disabled.
    ///
    /// The book is sized delta-neutral at open and then drifts, because jitoSOL
    /// appreciates against SOL at the staking rate (~6.5%/yr, so ~1.6 bps/day).
    /// Left alone, that accrual is unhedged SOL exposure — which is the yield
    /// earned in SOL rather than in dollars. `rebalance_hedge` sweeps it back;
    /// this band is what stops it churning on noise between sweeps.
    pub delta_band_bps: u16,

    /// Per-call ceiling on a rebalance order, in base lots. `0` = disabled.
    ///
    /// Bounds market impact: a rebalance is a market order, and the venue's book
    /// is thin enough that an unclipped correction after a long quiet period
    /// would pay for its own slippage several times over. Large corrections walk
    /// in over several calls instead.
    pub max_rebalance_clip_lots: u64,

    /// Unix seconds of the last `rebalance_hedge` that actually traded.
    pub last_rebalance_ts: i64,

    /// Collateral/notional floor, bps, below which `reduce_position` becomes
    /// PERMISSIONLESS. `0` = disabled (keeper-only).
    ///
    /// The independent margin trigger. `emergency_close` fires on NAV drawdown,
    /// but a hedged book does not lose NAV in a rally — it loses MARGIN while the
    /// offsetting jitoSOL gain sits where Phoenix cannot count it. This is the
    /// only breaker watching that, and making it permissionless is the point: it
    /// must not depend on the keeper being alive.
    pub hard_margin_floor_bps: u16,

    // ─── Mint rate limit ─────────────────────────────────────────────────────
    /// Length of the rate-limit window, seconds. `0` = disabled.
    ///
    /// `deposit_cap_usdc` is a STOCK cap on total NAV; this is a FLOW cap. They
    /// answer different questions: the cap asks "how big may this vault get",
    /// the limit asks "how fast may it get there". A vault that fills its cap in
    /// one block has had no chance to prove the machinery works.
    pub mint_window_seconds: u32,

    /// USDC mintable per window. `0` = disabled.
    pub mint_limit_per_window_usdc: u64,

    /// Start of the current window, and USDC minted within it.
    pub mint_window_start_ts: i64,
    pub minted_in_window_usdc: u64,

    /// Monotonic `client_order_id` for venue orders.
    ///
    /// Every call site used to pass `now as u128`, so two orders in the same
    /// second collided — which a resize can do, since it may place an order in
    /// the same second as a close.
    pub client_order_seq: u64,

    /// Phoenix's perp asset map for `phoenix_market`, pinned at `enable_phoenix`.
    ///
    /// Every other account in the order path is pinned — trader, market, global
    /// config, spline — and this was the one gap (PHX2). It is not derivable: it
    /// comes from Phoenix's own exchange snapshot, so it has to be recorded.
    /// `emergency_close` is permissionless, which is what makes an unpinned
    /// account in that path worth closing rather than documenting.
    pub phoenix_perp_asset_map: Pubkey,
}

impl Vault {
    pub const SEED: &'static [u8] = b"vault";
    pub const SIZE: usize = 8 + <Vault as anchor_lang::Space>::INIT_SPACE;

    /// Gross effective NAV = cached_nav − queue_pending.
    /// This is the value attributable to shareholders *before* accrued (but not
    /// yet collected) performance fees are set aside. Used as the anchor for
    /// perf-fee crystallization (`accrue_perf_fees`) so the high-water mark
    /// tracks pre-fee gains monotonically.
    pub fn gross_effective_nav_usdc(&self) -> u64 {
        self.cached_nav_usdc
            .saturating_sub(self.queue_pending_usdc)
    }

    /// Net effective NAV = gross − pending (accrued-but-uncollected) perf fees.
    /// This is what shareholders actually own, so it drives the share price used
    /// by deposit / withdraw. Subtracting the accrued fee here means collecting
    /// it later is price-neutral (no step-down at collection) and an exiting
    /// holder can't dodge the fee they've already accrued.
    pub fn effective_nav_usdc(&self) -> u64 {
        self.gross_effective_nav_usdc()
            .saturating_sub(self.pending_perf_fees_usdc)
    }

    pub fn share_price_1e9(&self) -> u64 {
        if self.total_shares == 0 {
            return 1_000_000_000;
        }
        let nav = self.effective_nav_usdc() as u128;
        let scaled = nav.saturating_mul(1_000_000_000);
        let per_share = scaled / (self.total_shares as u128).max(1);
        per_share.min(u64::MAX as u128) as u64
    }

    /// Gross share price (1e9 scale) — pre-fee, over gross effective NAV. This is
    /// the value the high-water mark compares against; `share_price_1e9` (net)
    /// is always ≤ this.
    pub fn gross_share_price_1e9(&self) -> u64 {
        if self.total_shares == 0 {
            return 1_000_000_000;
        }
        let nav = self.gross_effective_nav_usdc() as u128;
        let scaled = nav.saturating_mul(1_000_000_000);
        let per_share = scaled / (self.total_shares as u128).max(1);
        per_share.min(u64::MAX as u128) as u64
    }

    /// Crystallize performance fees on any gain above the high-water mark, in
    /// per-price-change increments. Called wherever the price can move (settle,
    /// attest_nav) and defensively before minting in deposit, so the HWM is
    /// always caught up to the current gross price *before* new shares enter.
    /// That is what prevents a fresh depositor from being charged a fee on
    /// appreciation that happened before they arrived (the phantom-gain bug):
    /// the fee is reserved into `pending_perf_fees_usdc` on the shares that
    /// existed during the gain, then the HWM advances, so later-minted shares
    /// only ever accrue on gains from their own entry price up.
    ///
    /// Rounds down (favours shareholders) and clamps so the reserved fee can
    /// never exceed the gross NAV it is drawn from.
    /// Seconds in a year, for the hurdle ratchet.
    pub const SECONDS_PER_YEAR: u128 = 31_536_000;

    /// How far the hurdle may push the benchmark above the current gross share
    /// price before it stops advancing, in bps. See `accrue_perf_fees`.
    pub const MAX_HURDLE_GAP_BPS: u128 = 500; // 5%

    /// Shortest interval the hurdle will ratchet over. See `accrue_perf_fees`.
    pub const HURDLE_MIN_ACCRUAL_SECONDS: i64 = 3_600;

    /// Crystallize performance fees, charging only on the excess over the
    /// hurdle. `now` drives the benchmark ratchet.
    pub fn accrue_perf_fees(&mut self, now: i64) {
        // Whether the hurdle clock moves forward on this call. Held back when too
        // little time has passed to ratchet accurately — see below.
        let mut advance_hurdle_clock = true;

        // Advance the benchmark for elapsed time BEFORE comparing, so the fee is
        // charged on out-performance rather than on the passage of time. Skipped
        // on the first ever call (`last_fee_accrual_ts == 0`), which would
        // otherwise ratchet from the unix epoch.
        if self.hurdle_apr_bps > 0 && self.last_fee_accrual_ts > 0 && self.total_shares > 0 {
            // CAP THE GAP. The ratchet runs on wall-clock time regardless of what
            // the vault earned, so without a bound a stretch of underperformance
            // opens a hole that never closes: five flat years would put the
            // benchmark ~19% over the share price and no plausible recovery year
            // would ever pay a fee again.
            //
            // The concrete trigger is a lending spike. USDC lending goes rich
            // during liquidation cascades, and the correct response is to raise
            // `hurdle_apr_bps` so the vault isn't charging for beta it didn't
            // earn. But the ratchet is one-way — a hurdle raised for a transient
            // spike and lowered afterwards still leaves the accumulated gap
            // behind permanently. Capping the gap makes that decision reversible
            // in effect: over-reacting costs at most `MAX_HURDLE_GAP_BPS`, not an
            // unbounded amount, so the operator can track the benchmark honestly
            // without betting the fee schedule on the spike being permanent.
            let ceiling = (self.gross_share_price_1e9() as u128)
                .saturating_mul(10_000 + Self::MAX_HURDLE_GAP_BPS)
                / 10_000;

            if (self.hwm_share_price_1e9 as u128) < ceiling {
                let dt = now.saturating_sub(self.last_fee_accrual_ts).max(0);

                // DON'T RATCHET OVER TINY INTERVALS. The growth term truncates to
                // whole 1e9-scale units, so a short interval throws away a large
                // FRACTION of its own increment. `settle` is permissionless, so
                // the call cadence is not ours to assume — and measured over a
                // year at a 4% hurdle the delivered ratchet was:
                //
                //     1s cadence   78.8% of intended   (truncation dominates)
                //     10s          97.3%
                //     1min       101.4%                (compounding dominates)
                //     1hr+       102.0%
                //
                // Under-delivering the hurdle INCREASES fees, so a fast crank was
                // holder-adverse. Holding the clock back until an hour of unratcheted
                // time has accumulated keeps the increment large enough that
                // truncation is under 0.03%, which makes the hurdle independent of
                // how often anyone cranks. The residual ~2% is compounding, which is
                // holder-favourable and the more defensible reading of a benchmark.
                //
                // Holding the clock also means a clock regression (`now` behind the
                // stored timestamp) can no longer drag the anchor backwards.
                if dt < Self::HURDLE_MIN_ACCRUAL_SECONDS {
                    advance_hurdle_clock = false;
                } else {
                    let growth = (self.hwm_share_price_1e9 as u128)
                        .saturating_mul(self.hurdle_apr_bps as u128)
                        .saturating_mul(dt as u128)
                        / (10_000u128 * Self::SECONDS_PER_YEAR);
                    let next = (self.hwm_share_price_1e9 as u128)
                        .saturating_add(growth)
                        .min(ceiling);
                    self.hwm_share_price_1e9 = next.min(u64::MAX as u128) as u64;
                }
            }
        }
        if advance_hurdle_clock {
            self.last_fee_accrual_ts = now;
        }

        if self.total_shares == 0 || self.perf_fee_bps == 0 {
            return;
        }
        let gross_price = self.gross_share_price_1e9();
        if gross_price <= self.hwm_share_price_1e9 {
            return;
        }
        let gain_per_share = gross_price.saturating_sub(self.hwm_share_price_1e9) as u128;
        // fee = gain_per_share × total_shares × perf_fee_bps / (1e9 × 1e4).
        let fee = gain_per_share
            .saturating_mul(self.total_shares as u128)
            .saturating_mul(self.perf_fee_bps as u128)
            .checked_div(10_000_000_000_000u128) // 1e9 (price scale) × 1e4 (bps) = 1e13
            .unwrap_or(0);
        let fee = fee.min(u64::MAX as u128) as u64;
        // Never reserve more than the gross NAV can back.
        let gross_eff = self.gross_effective_nav_usdc();
        self.pending_perf_fees_usdc = self
            .pending_perf_fees_usdc
            .saturating_add(fee)
            .min(gross_eff);
        self.hwm_share_price_1e9 = gross_price;
    }

    pub fn liquidity_buffer_target(&self) -> u64 {
        self.bps_of_effective_nav(self.liquidity_buffer_bps)
    }

    /// The raw-USDC slice of the buffer. Lending may draw idle down to here and
    /// no further; the remainder of `liquidity_buffer_target()` may sit in
    /// Kamino.
    ///
    /// **Zero means unconfigured, not "lend everything".** This field was carved out of
    /// reserved space, so any vault initialized before it existed deserializes
    /// it as 0 — those bytes were zero-filled. Treating 0
    /// literally would let `lend_idle_usdc` drain the whole buffer into Kamino
    /// and leave `withdraw_instant` with nothing to pay from, silently breaking
    /// the instant-redemption promise on upgrade. So 0 falls back to the full
    /// liquidity buffer, which is exactly the pre-split behaviour: an
    /// un-migrated vault keeps its entire buffer raw, and setting the field is
    /// how an admin opts into lending part of it.
    pub fn instant_buffer_target(&self) -> u64 {
        let bps = if self.instant_buffer_bps == 0 {
            self.liquidity_buffer_bps
        } else {
            self.instant_buffer_bps
        };
        self.bps_of_effective_nav(bps)
    }

    /// How much idle USDC an instruction may **spend** (open_position,
    /// add_margin) without breaking either buffer rule.
    ///
    /// Two constraints, and the tighter one binds:
    ///   1. raw idle must not fall below the instant tranche;
    ///   2. total buffer — idle plus what is lent — must not fall below
    ///      `liquidity_buffer_target()`.
    ///
    /// `usdc_lent_kamino` is tracked principal, so accrued interest makes the
    /// real redeemable value >= what this counts. Conservative on purpose.
    ///
    /// With nothing lent this reduces to `idle - liquidity_buffer_target()`,
    /// which is exactly the pre-split behaviour.
    pub fn spendable_idle_usdc(&self, idle: u64) -> u64 {
        let by_instant = idle.saturating_sub(self.instant_buffer_target());
        let total_buffer = (idle as u128).saturating_add(self.usdc_lent_kamino as u128);
        let by_total = total_buffer
            .saturating_sub(self.liquidity_buffer_target() as u128)
            .min(idle as u128) as u64;
        by_instant.min(by_total)
    }

    /// Whether a short of `new_lots` keeps the vault inside
    /// `max_position_base_lots` (0 = disabled). In Normal mode `open_position`
    /// ADDS to the existing short, so the cap applies to the total on the
    /// venue after the order, not to the order alone.
    pub fn short_within_size_cap(&self, new_lots: u64) -> bool {
        if self.max_position_base_lots == 0 {
            return true;
        }
        let existing = if self.position_mode == PositionMode::Normal {
            self.position_base_amount.unsigned_abs()
        } else {
            0
        };
        existing.saturating_add(new_lots) <= self.max_position_base_lots
    }

    /// Book an `open_position` fill. From Idle it starts the position. In
    /// Normal it adds to it: margin accumulates, and the mode and its dwell
    /// clock are left alone — the mode has not changed, and restarting the
    /// clock would hold off a close the regime may need. `venue_base_lots_after`
    /// is the venue's total either way, which `close_position` sizes from.
    pub fn record_open(&mut self, venue_base_lots_after: i64, margin_usdc: u64, now: i64) -> Result<()> {
        if self.position_mode == PositionMode::Normal {
            self.usdc_margin_posted = self
                .usdc_margin_posted
                .checked_add(margin_usdc)
                .ok_or(crate::errors::KsusdError::MathOverflow)?;
        } else {
            self.position_mode = PositionMode::Normal;
            self.usdc_margin_posted = margin_usdc;
            self.last_mode_change_ts = now;
        }
        self.position_base_amount = venue_base_lots_after;
        Ok(())
    }

    fn bps_of_effective_nav(&self, bps: u16) -> u64 {
        let nav = self.effective_nav_usdc() as u128;
        ((nav.saturating_mul(bps as u128)) / 10_000).min(u64::MAX as u128) as u64
    }

    /// Hard ceiling on TOTAL posted Phoenix margin: half of effective NAV.
    ///
    /// `min_margin_bps` is a floor and only binds at entry, so without this
    /// nothing stops repeated `add_margin` calls from relocating the whole vault
    /// onto the venue. Legitimate margin at the ~10x target is ~9% of NAV; the
    /// headroom to 50% exists because DEFENDING the position is the point — a
    /// 30% adverse move on a 1x-notional short needs roughly 9% + 27% of NAV
    /// posted before Phoenix stops threatening liquidation. Tighter than this
    /// would block the top-up that `add_margin` exists to perform.
    pub fn margin_cap_usdc(&self) -> u64 {
        self.effective_nav_usdc() / MAX_MARGIN_FRACTION_OF_NAV
    }


    /// Next `client_order_id` for a venue order, bumping the counter.
    ///
    /// Every call site used to pass `now as u128`, which is only unique if no
    /// two orders land in the same second. That was true while the only orders
    /// were a full open and a full close; it stops being true once a resize can
    /// trade alongside them. A monotonic counter is unique by construction.
    pub fn next_client_order_id(&mut self) -> u128 {
        self.client_order_seq = self.client_order_seq.wrapping_add(1);
        self.client_order_seq as u128
    }

    pub fn require_not_paused(&self) -> Result<()> {
        require!(!self.paused, crate::errors::KsusdError::Paused);
        Ok(())
    }

    pub fn require_admin(&self, signer: &Pubkey) -> Result<()> {
        require!(self.admin == *signer, crate::errors::KsusdError::Unauthorized);
        Ok(())
    }

    pub fn is_authorized_keeper(&self, signer: &Pubkey) -> bool {
        self.authorized_keeper == *signer
    }

    pub fn require_keeper(&self, signer: &Pubkey) -> Result<()> {
        require!(
            self.is_authorized_keeper(signer),
            crate::errors::KsusdError::Unauthorized
        );
        Ok(())
    }
}

/// A queued withdrawal request. One PDA per request, keyed by (vault, request_id).
#[account]
#[derive(InitSpace)]
pub struct WithdrawalRequest {
    pub vault: Pubkey,
    pub user: Pubkey,
    pub user_usdc_account: Pubkey,
    /// USDC owed at the share price when shares were burned (upper bound).
    pub usdc_owed: u64,
    /// Number of shares burned (used for price-at-process haircut).
    pub shares_burned: u64,
    pub request_id: u64,
    pub requested_ts: i64,
    pub bump: u8,
    pub _padding: [u8; 7],
}

impl WithdrawalRequest {
    pub const SIZE: usize = 8 + <WithdrawalRequest as anchor_lang::Space>::INIT_SPACE;
    pub const SEED: &'static [u8] = b"withdrawal_request";
}

#[cfg(test)]
mod vault_tests;

// ─── Delta maths ─────────────────────────────────────────────────────────────
//
// Extracted as free functions with no `Clock`, no accounts and no `self`, for
// the same reason `oracle::is_depegged` was (finding G3): the decision is the
// part worth testing, and burying it in a handler is what let a guard ship that
// could not fire. Every one of these is exercised by `delta_tests` below.

/// SOL-equivalent (1e9) of a jitoSOL balance, at the stake-pool redemption rate.
///
/// jitoSOL is NOT SOL. It appreciates against it at the staking rate — 1.2975
/// SOL per jitoSOL as of 2026-08, climbing every epoch. Hedging the token count
/// one-for-one would leave the book ~23% under-hedged and drifting further.
pub fn jitosol_to_sol_1e9(jitosol_native: u64, rr_1e9: u64) -> u128 {
    (jitosol_native as u128)
        .saturating_mul(rr_1e9 as u128)
        / 1_000_000_000u128
}

/// Base lots needed to hedge a SOL-equivalent exposure. Rounds to nearest —
/// half a lot is not tradeable in either direction.
pub fn hedge_target_lots(sol_1e9: u128, base_lot_size_1e9: u64) -> u64 {
    if base_lot_size_1e9 == 0 {
        return 0;
    }
    let lot = base_lot_size_1e9 as u128;
    ((sol_1e9.saturating_add(lot / 2)) / lot).min(u64::MAX as u128) as u64
}

/// Lots `open_position` must SELL so the venue's total short equals
/// `target_lots`, given the signed position before the order.
///
/// Sized from the jitoSOL the swap actually delivered, not the keeper's quote:
/// a fill that beats or trails the quote is hedged exactly, instead of
/// reverting against a tolerance. `base_lots_before` is signed (short < 0);
/// close residue in either direction is absorbed, since the order sets the
/// TOTAL. The keeper's `max_lots` bounds it — a ceiling, not the size.
///
/// None when nothing needs selling: the venue already holds the target or more.
pub fn short_order_lots(target_lots: u64, base_lots_before: i64, max_lots: u64) -> Option<u64> {
    let needed = (base_lots_before as i128).saturating_add(target_lots as i128);
    if needed <= 0 {
        return None;
    }
    Some((needed.min(u64::MAX as i128) as u64).min(max_lots))
}

/// USDC (6dp) value of `lots` base lots at `sol_price_1e8`.
///
/// `lots × lot_size_1e9 × price_1e8 / 1e11` — the 1e11 is 1e9 (SOL scale) ×
/// 1e8 (price scale) ÷ 1e6 (USDC scale), the same divisor `attest_nav` uses for
/// the jitoSOL leg. Keep them in lockstep.
pub fn lots_to_usdc(lots: u64, base_lot_size_1e9: u64, sol_price_1e8: u64) -> u128 {
    (lots as u128)
        .saturating_mul(base_lot_size_1e9 as u128)
        .saturating_mul(sol_price_1e8 as u128)
        / 100_000_000_000u128
}

/// How far off-hedge the book is, in bps of effective NAV. Returns 0 when NAV
/// is zero rather than dividing by it.
pub fn delta_bps(delta_usdc: u128, effective_nav_usdc: u64) -> u64 {
    if effective_nav_usdc == 0 {
        return 0;
    }
    (delta_usdc.saturating_mul(10_000) / effective_nav_usdc as u128).min(u64::MAX as u128) as u64
}

/// Whether a short of `short_lots` hedges a spot leg whose target is
/// `target_lots`, to within `slippage_bps` of the target plus one lot.
///
/// The keeper sizes the short off the Jupiter QUOTE, before the swap lands; the
/// swap then delivers anything from the slippage floor upward. So the honest
/// gap between a correctly sized short and the realized target is one slippage
/// band, plus a lot for the two sides rounding to nearest independently.
/// Anything wider is not a quote-vs-fill difference — it is a mis-sized hedge.
pub fn hedge_within_tolerance(short_lots: u64, target_lots: u64, slippage_bps: u16) -> bool {
    let tolerance = (target_lots as u128)
        .saturating_mul(slippage_bps as u128)
        .div_ceil(10_000)
        .saturating_add(1);
    (short_lots as u128).abs_diff(target_lots as u128) <= tolerance
}

#[cfg(test)]
mod hedge_tolerance_tests {
    use super::*;

    #[test]
    fn exact_and_rounding_gaps_pass() {
        assert!(hedge_within_tolerance(12_975, 12_975, 50));
        assert!(hedge_within_tolerance(12_976, 12_975, 0));
        assert!(hedge_within_tolerance(12_974, 12_975, 0));
    }

    #[test]
    fn a_fill_inside_the_slippage_band_passes() {
        // 50 bps of 12_975 is 64.9 → 65, plus one lot of rounding.
        assert!(hedge_within_tolerance(12_975 + 66, 12_975, 50));
        assert!(hedge_within_tolerance(12_975 - 66, 12_975, 50));
        assert!(!hedge_within_tolerance(12_975 + 67, 12_975, 50));
        assert!(!hedge_within_tolerance(12_975 - 67, 12_975, 50));
    }

    #[test]
    fn hedging_the_token_count_is_rejected() {
        // 100 jitoSOL sized as 100 SOL: ~23% light, far outside any band.
        assert!(!hedge_within_tolerance(10_000, 12_975, 50));
    }

    #[test]
    fn a_short_with_no_spot_leg_is_rejected_beyond_one_lot() {
        assert!(!hedge_within_tolerance(2, 0, 50));
        assert!(!hedge_within_tolerance(1_000, 0, 1_000));
    }
}

#[cfg(test)]
mod short_order_tests {
    use super::*;

    #[test]
    fn an_open_from_flat_sells_the_whole_target() {
        assert_eq!(short_order_lots(3_800, 0, 4_000), Some(3_800));
    }

    #[test]
    fn a_fill_that_beats_the_quote_is_hedged_exactly_up_to_the_ceiling() {
        // Quote implied 3_800; the swap delivered enough for 3_830.
        assert_eq!(short_order_lots(3_830, 0, 3_900), Some(3_830));
        // The ceiling still binds — the post-fill tolerance check catches a gap.
        assert_eq!(short_order_lots(3_830, 0, 3_810), Some(3_810));
    }

    #[test]
    fn an_add_sells_only_the_difference() {
        // Holding a 3_800-lot short; new jitoSOL lifts the target to 6_100.
        assert_eq!(short_order_lots(6_100, -3_800, 10_000), Some(2_300));
    }

    #[test]
    fn close_residue_in_either_direction_is_absorbed() {
        assert_eq!(short_order_lots(1_000, 40, 2_000), Some(1_040), "a long residue is sold through");
        assert_eq!(short_order_lots(1_000, -40, 2_000), Some(960), "a short residue counts toward the target");
    }

    #[test]
    fn nothing_to_sell_when_already_at_or_past_target() {
        assert_eq!(short_order_lots(1_000, -1_000, 2_000), None);
        assert_eq!(short_order_lots(1_000, -1_200, 2_000), None);
        assert_eq!(short_order_lots(0, 0, 2_000), None, "margin with no spot leg has nothing to hedge");
    }
}

#[cfg(test)]
mod delta_tests {
    use super::*;

    /// Live figures, 2026-08: 1.297489 SOL per jitoSOL, SOL at $95.5743,
    /// SOL-PERP at 0.01 SOL per base lot.
    const RR: u64 = 1_297_489_000;
    const LOT: u64 = 10_000_000;
    const SOL_PX: u64 = 9_557_430_000;

    #[test]
    fn hedging_the_token_count_leaves_the_book_badly_short() {
        // THE conversion this exists to stop. 100 jitoSOL is 129.75 SOL of
        // exposure, not 100 — hedging the raw count under-hedges by ~23%, and
        // the gap widens every epoch as the redemption rate climbs.
        let sol = jitosol_to_sol_1e9(100_000_000_000, RR);
        assert_eq!(sol, 129_748_900_000);
        let correct = hedge_target_lots(sol, LOT);
        let naive = hedge_target_lots(100_000_000_000, LOT);
        assert_eq!(correct, 12_975);
        assert_eq!(naive, 10_000);
        assert!((correct - naive) * 100 / correct >= 22);
    }

    #[test]
    fn target_rounds_to_nearest_lot() {
        // 1.005 SOL is 100.5 lots; a half lot is not tradeable either way.
        assert_eq!(hedge_target_lots(1_005_000_000, LOT), 101);
        assert_eq!(hedge_target_lots(1_004_000_000, LOT), 100);
    }

    #[test]
    fn a_zero_lot_size_yields_no_target_rather_than_dividing_by_zero() {
        assert_eq!(hedge_target_lots(129_748_900_000, 0), 0);
    }

    #[test]
    fn an_empty_spot_leg_needs_no_hedge() {
        assert_eq!(jitosol_to_sol_1e9(0, RR), 0);
        assert_eq!(hedge_target_lots(0, LOT), 0);
    }

    #[test]
    fn lot_valuation_matches_the_attest_nav_divisor() {
        // 7 lots = 0.07 SOL at $95.5743 = $6.690201.
        assert_eq!(lots_to_usdc(7, LOT, SOL_PX), 6_690_201);
        assert_eq!(lots_to_usdc(0, LOT, SOL_PX), 0);
    }

    #[test]
    fn delta_is_measured_against_effective_nav() {
        // $250 off-hedge on a $100k book is 25 bps — exactly the default band.
        assert_eq!(delta_bps(250_000_000, 100_000_000_000), 25);
        assert_eq!(delta_bps(0, 100_000_000_000), 0);
    }

    #[test]
    fn a_zero_nav_vault_reports_no_delta_rather_than_panicking() {
        assert_eq!(delta_bps(1_000_000, 0), 0);
    }

    #[test]
    fn accrual_alone_breaches_a_25bps_band_in_about_two_weeks() {
        // The cadence claim in the docs, checked rather than asserted. jitoSOL
        // accrues ~6.5%/yr against SOL, so a fully hedged book drifts ~1.6
        // bps/day; 25 bps is therefore a bit over a fortnight.
        let jitosol = 100_000_000_000u64;
        let nav = lots_to_usdc(hedge_target_lots(jitosol_to_sol_1e9(jitosol, RR), LOT), LOT, SOL_PX);
        let daily = 0.065f64 / 365.0;
        let mut days = 0;
        loop {
            days += 1;
            let rr_then = (RR as f64 * (1.0 + daily * days as f64)) as u64;
            let target = hedge_target_lots(jitosol_to_sol_1e9(jitosol, rr_then), LOT);
            let drift = lots_to_usdc(target - hedge_target_lots(jitosol_to_sol_1e9(jitosol, RR), LOT), LOT, SOL_PX);
            if delta_bps(drift, nav as u64) >= 25 {
                break;
            }
            assert!(days < 60, "band never breached — drift model is wrong");
        }
        assert!((12..=20).contains(&days), "expected ~2 weeks, got {days}");
    }
}

/// Total equity the vault holds at the perp venue, USDC 6dp, signed.
///
/// `collateral + quote_entry + mark`, where mark is the position valued at the
/// oracle price. At the fill price the last two cancel and equity is exactly the
/// collateral — which is the invariant worth remembering, because it means the
/// position contributes nothing to NAV until the market moves.
///
/// Collateral ALONE is not the answer, and the comment in `close_position`
/// suggesting otherwise misleads: measured on a fork, a 7-lot short showed
/// 9,997,672 of collateral against 9,958,171 of true equity — they differ by
/// exactly the entry slippage, which is unrealized PnL by another name.
pub fn perp_equity_usdc(
    quote_collateral: i64,
    quote_entry: i64,
    base_lots: i64,
    base_lot_size_1e9: u64,
    sol_price_1e8: u64,
) -> i128 {
    let mark = lots_to_usdc(
        base_lots.unsigned_abs(),
        base_lot_size_1e9,
        sol_price_1e8,
    ) as i128;
    // A short is negative lots, and buying it back COSTS the mark.
    let signed_mark = if base_lots < 0 { -mark } else { mark };
    (quote_collateral as i128) + (quote_entry as i128) + signed_mark
}

#[cfg(test)]
mod perp_equity_tests {
    use super::*;

    // The captured 7-lot short from `scripts/fork/fixtures/trader-position.json`,
    // and the Pyth SOL price it was marked against.
    const COLLATERAL: i64 = 9_997_672;
    const QUOTE_ENTRY: i64 = 6_650_700;
    const LOTS: i64 = -7;
    const LOT: u64 = 10_000_000;
    const SOL_PX: u64 = 9_557_430_000;

    #[test]
    fn reproduces_the_venues_own_entry_slippage() {
        // The fill printed at $95.01 against a $95.5743 mark — 59 bps low,
        // because a 7-lot sell walked down the book. Marking it must therefore
        // show ~59 bps of unrealized LOSS, and it does.
        let equity = perp_equity_usdc(COLLATERAL, QUOTE_ENTRY, LOTS, LOT, SOL_PX);
        let upnl = equity - COLLATERAL as i128;
        assert_eq!(upnl, -39_501);
        let bps = upnl * 10_000 / QUOTE_ENTRY as i128;
        assert_eq!(bps, -59);
    }

    #[test]
    fn nets_to_collateral_when_marked_at_its_own_fill_price() {
        let fill_px = 9_501_000_000; // $95.01
        assert_eq!(
            perp_equity_usdc(COLLATERAL, QUOTE_ENTRY, LOTS, LOT, fill_px),
            COLLATERAL as i128
        );
    }

    #[test]
    fn a_short_gains_as_sol_falls_and_loses_as_it_rises() {
        let at = |px: u64| perp_equity_usdc(COLLATERAL, QUOTE_ENTRY, LOTS, LOT, px);
        assert!(at(8_000_000_000) > at(9_501_000_000));
        assert!(at(11_000_000_000) < at(9_501_000_000));
    }

    #[test]
    fn a_flat_trader_is_worth_exactly_its_collateral() {
        assert_eq!(perp_equity_usdc(COLLATERAL, 0, 0, LOT, SOL_PX), COLLATERAL as i128);
    }

    #[test]
    fn an_underwater_position_can_drive_equity_negative() {
        // Not a state the vault should reach, but the maths must express it
        // rather than saturating at zero and hiding a hole.
        assert!(perp_equity_usdc(1_000, 6_650_700, -7, LOT, 20_000_000_000) < 0);
    }
}

/// Largest short, in base lots, that a given collateral can carry at
/// `min_margin_bps`.
///
/// The hedge TARGET is a function of the spot leg; the short that can actually
/// be carried is a function of what is posted at the venue. Keeping the two
/// apart is the point — `rebalance_hedge` computes the first and is clamped by
/// the second, so correcting delta can never walk the book into a position its
/// own margin cannot support.
///
/// Returns `u64::MAX` when the leverage floor is disabled, since nothing binds.
pub fn max_lots_for_collateral(
    quote_collateral: i64,
    min_margin_bps: u16,
    base_lot_lamports: u64,
    sol_price_1e8: u64,
) -> u64 {
    if min_margin_bps == 0 {
        return u64::MAX;
    }
    if quote_collateral <= 0 || base_lot_lamports == 0 || sol_price_1e8 == 0 {
        return 0;
    }
    let supported_notional = (quote_collateral as u128).saturating_mul(10_000) / min_margin_bps as u128;
    let per_lot = (base_lot_lamports as u128).saturating_mul(sol_price_1e8 as u128);
    (supported_notional.saturating_mul(100_000_000_000u128) / per_lot).min(u64::MAX as u128) as u64
}

#[cfg(test)]
mod collateral_bound_tests {
    use super::*;

    const LOT: u64 = 10_000_000;      // 0.01 SOL
    const PX: u64 = 9_557_430_000;    // $95.5743
    const BPS: u16 = 900;             // ~10.1x

    #[test]
    fn collateral_sets_a_ceiling_the_spot_leg_does_not() {
        // $10 of collateral at a 9% floor carries ~$111 of notional, which at
        // $0.9557 a lot is ~116 lots — regardless of how much jitoSOL is held.
        let lots = max_lots_for_collateral(10_000_000, BPS, LOT, PX);
        assert_eq!(lots, 116);
        let notional = lots_to_usdc(lots, LOT, PX);
        let required = notional * BPS as u128 / 10_000;
        assert!(required <= 10_000_000, "the bound must be self-consistent");
    }

    #[test]
    fn more_collateral_carries_a_bigger_short() {
        let a = max_lots_for_collateral(10_000_000, BPS, LOT, PX);
        let b = max_lots_for_collateral(20_000_000, BPS, LOT, PX);
        assert_eq!(b, a * 2);
    }

    #[test]
    fn a_higher_sol_price_carries_fewer_lots() {
        // Each lot is worth more, so the same collateral backs fewer of them.
        let cheap = max_lots_for_collateral(10_000_000, BPS, LOT, PX);
        let dear = max_lots_for_collateral(10_000_000, BPS, LOT, PX * 2);
        assert_eq!(dear, cheap / 2);
    }

    #[test]
    fn a_tighter_leverage_floor_carries_fewer_lots() {
        let loose = max_lots_for_collateral(10_000_000, 900, LOT, PX);
        let tight = max_lots_for_collateral(10_000_000, 1_800, LOT, PX);
        assert_eq!(tight, loose / 2);
    }

    #[test]
    fn no_collateral_carries_no_short() {
        assert_eq!(max_lots_for_collateral(0, BPS, LOT, PX), 0);
        assert_eq!(max_lots_for_collateral(-5_000, BPS, LOT, PX), 0);
    }

    #[test]
    fn a_disabled_leverage_floor_does_not_bind() {
        assert_eq!(max_lots_for_collateral(10_000_000, 0, LOT, PX), u64::MAX);
    }
}

/// The largest reduction a permissionless caller may make, in base lots.
///
/// A stranger below the hard floor may DEFEND the position, not liquidate it.
/// Bounding this matters because the reduction is otherwise capped only by the
/// outstanding size: one call could unwind the whole book, ending the carry and
/// paying round-trip slippage on both legs, when a slice would have restored
/// health. The keeper is not bounded here — it is trusted to close fully.
///
/// The target is `min_margin_bps`, the same ratio `open_position` demands on
/// entry. Restoring only to the hard floor would leave the position one tick
/// from re-opening the permissionless window, so it would flap; restoring to
/// the entry ratio is the vault's own definition of healthy and needs no new
/// parameter.
///
/// Health is `collateral / notional`, and closing lots shrinks the denominator
/// only, so the lots that must REMAIN are `collateral * 1e4 / (target * value
/// per lot)`. Anything beyond that is liquidation, not defence.
pub fn max_permissionless_reduce_lots(
    quote_collateral: i64,
    current_lots: u64,
    base_lot_lamports: u64,
    sol_price_1e8: u64,
    target_bps: u16,
) -> u64 {
    // With no target configured there is nothing to restore to, so fall back to
    // the outstanding size rather than blocking the defence entirely.
    if target_bps == 0 {
        return current_lots;
    }
    if quote_collateral <= 0 {
        return current_lots; // no collateral left — a full unwind IS the defence
    }
    let supported = max_lots_for_collateral(quote_collateral, target_bps, base_lot_lamports, sol_price_1e8);
    current_lots.saturating_sub(supported)
}
