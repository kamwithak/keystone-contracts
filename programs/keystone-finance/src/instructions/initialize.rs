use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::KsusdError;
use crate::state::{PositionMode, Vault};

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = admin,
        space = Vault::SIZE,
        seeds = [Vault::SEED],
        bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    /// ksUSD share mint. Authority will be the vault PDA.
    #[account(
        init,
        payer = admin,
        mint::decimals = 6,
        mint::authority = vault,
        mint::freeze_authority = vault,
    )]
    pub ksusd_mint: Box<Account<'info, Mint>>,

    pub usdc_mint: Box<Account<'info, Mint>>,
    pub jitosol_mint: Box<Account<'info, Mint>>,

    /// Vault's MAIN USDC account — the canonical associated token account of
    /// (vault, usdc_mint). Every value-moving instruction pins its
    /// `vault_usdc_account` to this derived address, so it can never be
    /// substituted (e.g. with an attacker-created vault-owned token account).
    #[account(
        init,
        payer = admin,
        associated_token::mint = usdc_mint,
        associated_token::authority = vault,
    )]
    pub vault_usdc_account: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub admin: Signer<'info>,

    // WHO IS ALLOWED TO BE ADMIN. `initialize` creates a singleton PDA, so
    // whoever calls it first owns the vault. Deploying and initializing are
    // separate transactions, which leaves a window between them in which any
    // observer could take it: the vault would be empty, but they would hold the
    // admin authority over the program's canonical vault address, and the only
    // remedy is rotating the program id and redeploying.
    //
    // So the initializer must be the program's upgrade authority — the one key
    // that provably already controls this program. This is Anchor's documented
    // answer to bootstrapping an admin: the authority to set it has to come from
    // somewhere outside the account being created.
    //
    // The upgrade authority moves to the multisig AFTER initialization (see the
    // launch checklist), so at this point it is still the deployer.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ KsusdError::Unauthorized)]
    pub program: Program<'info, crate::program::KeystoneFinance>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ KsusdError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitializeParams {
    pub liquidity_buffer_bps: u16,
    pub instant_buffer_bps: u16,
    pub funding_threshold_normal_bps: i32,
    pub perf_fee_bps: u16,
    pub min_dwell_seconds: u32,
    pub max_swap_slippage_bps: u16,
    pub emergency_close_dd_bps: u16,
    pub deposit_cap_usdc: u64,
    pub min_request_shares: u64,
    pub max_pending_queue_usdc: u64,
    pub max_nav_change_bps_per_hour: u16,
    pub funding_max_staleness_seconds: u32,
    pub consecutive_dd_settles_required: u8,
    pub authorized_keeper: Pubkey,
    pub lst_depeg_bps: u16,
    /// Minimum Phoenix margin as bps of deployed capital. Bounds leverage at
    /// `(10_000 - min_margin_bps) / min_margin_bps`. `0` = disabled, which is
    /// correct for a parked-only vault; set it before enabling the perp leg.
    pub min_margin_bps: u16,
    /// Hurdle (bps/yr) the vault must beat before any performance fee applies.
    /// `0` = no hurdle. Should track the USDC lending benchmark.
    pub hurdle_apr_bps: u16,
}

impl Default for InitializeParams {
    fn default() -> Self {
        Self {
            liquidity_buffer_bps: 1_000,
            // 2% raw, so 8 of the 10 points of buffer earn the lending rate
            // instead of nothing. Sized to cover ordinary redemption traffic at
            // the $500k launch cap (~$10k) without a Kamino round-trip; anything
            // larger was always going to the queue anyway. Raising this trades
            // yield for instant-exit depth.
            instant_buffer_bps: 200,
            // +12, matching `init-v1.ts` and the backtest: the basis-vs-parked
            // break-even at jitoSOL's 4.94% pool APY and the 4.51% USDC lending
            // rate. Nothing constructs this Default, so it is not what deploys —
            // but a stale value sitting in the same struct as the real one is
            // exactly what gets copied by someone in a hurry.
            funding_threshold_normal_bps: 12,
            perf_fee_bps: 2_000,
            min_dwell_seconds: 12 * 3_600,
            max_swap_slippage_bps: 50,
            emergency_close_dd_bps: 500,
            // Default: $500k launch cap — venue-derived from
            // min(15% of Phoenix SOL-PERP OI, 25% of the 30-DAY MEDIAN daily
            // volume). Measured 2026-09-05: OI $4.15M → $622k, median volume
            // $5.24M/day → $1.31M, so the OI limb binds at ~$622k of hedge and
            // $500k sits inside it — the whole vault is hedgeable at that book.
            //
            // WHICH LIMB BINDS IS NOT FIXED. On 2026-07-30 the volume limb
            // bound, and by a similar margin the other way: OI $3.31M → $497k
            // against median volume $0.79M/day → $198k. Taking the min of both
            // is the whole point; a cap derived from one limb and left alone
            // goes wrong as soon as the other moves.
            //
            // The median stays load-bearing even though volume is not what
            // binds today: mean $5.72M against median $5.24M, p25 $3.48M. The
            // volume limb is an EXIT constraint, so it has to hold on an
            // ordinary day, and the mean/median gap reopens on any spike. On a
            // 60-day window the quartile day still binds, at a $216k limb.
            //
            // The binding limb is a SPOT reading and moves faster than review.
            // Volume gets 30 days and a median; open interest is one number,
            // and on 2026-08-21 it ran $3.03M → $3.43M within half an hour,
            // moving the limb $454k → $515k. That is why $500k sits below the
            // reading rather than at it. Re-measure, do not quote:
            //   npm run phoenix:capacity
            // Ramp only as measured capacity grows. Set u64::MAX for uncapped,
            // or 0 to fully pause deposits. See `Vault::deposit_cap_usdc`.
            deposit_cap_usdc: 500_000_000_000,
            min_request_shares: 1_000_000,                  // 1 ksUSD min
            max_pending_queue_usdc: u64::MAX,               // disabled by default
            // ±10%/hr. Was 50%, which was far looser than anything this vault
            // can legitimately do: it is delta-neutral and drifts ~6%/yr, and
            // deposits/withdrawals write `cached_nav_usdc` directly rather than
            // going through `attest_nav`, so flows never need this headroom.
            //
            // Tight matters because this bounds a feedback loop rather than a
            // single number: the `add_margin` ceiling is `effective_nav / 2`,
            // and posting margin widens `attest_nav`'s own oracle ceiling
            // (`margin_envelope = usdc_margin_posted * 2`). A compromised keeper
            // can therefore walk attest-up -> post-more -> attest-up again, and
            // this cap is the step size of that walk.
            max_nav_change_bps_per_hour: 1_000,
            funding_max_staleness_seconds: 6 * 3_600,       // 6h
            consecutive_dd_settles_required: 2,
            authorized_keeper: Pubkey::default(),
            lst_depeg_bps: 500,                             // 5% jitoSOL/SOL depeg
            // 9% margin => <= ~10.1x, the v1 target. Harmless while parked
            // (nothing reads it until open_position), and it means a vault that
            // later enables the perp leg is bounded by default rather than
            // depending on the operator remembering to set it.
            min_margin_bps: 900,
            // A FALLBACK, not the launch value. This stands in for the USDC
            // lending rate, and the vault is parked (lending) most of the time —
            // without it the 20% fee applies to the parked leg and a holder nets
            // ~70bps LESS than depositing the USDC themselves.
            //
            // It goes stale fast: chosen at 350 when Kamino USDC paid 3.50%, and
            // 4.22% four days later. `scripts/mainnet/init-v1.ts` MEASURES the
            // live rate and refuses to deploy to mainnet without one, so this
            // default should only ever be hit by tests and local runs.
            hurdle_apr_bps: 400,
        }
    }
}

pub fn handler(ctx: Context<Initialize>, params: InitializeParams) -> Result<()> {
    // Mint pinning (audit next-pass #1). The canonical USDC + jitoSOL addresses
    // are hardcoded so a compromised or typo'd deploy cannot pin a fake
    // collateral. The check is never waived: the `devnet` build swaps the USDC
    // pin for the devnet test mint, because mainnet USDC does not exist on
    // devnet and the keeper soak needs a vault there. jitoSOL is a real mint on
    // devnet, so its pin is shared. `deploy-mainnet.sh` refuses any binary that
    // carries the devnet pin.
    {
        #[cfg(not(feature = "devnet"))]
        const USDC_PINNED: Pubkey =
            pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
        #[cfg(feature = "devnet")]
        const USDC_PINNED: Pubkey =
            pubkey!("3wtMD9NVz4QvmtGw3ZvYva1BvWQzRAavC1r1tBYJJXvc");
        const JITOSOL_MAINNET: Pubkey =
            pubkey!("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
        require!(
            ctx.accounts.usdc_mint.key() == USDC_PINNED,
            KsusdError::InvalidMint
        );
        require!(
            ctx.accounts.jitosol_mint.key() == JITOSOL_MAINNET,
            KsusdError::InvalidMint
        );
    }

    require!(params.perf_fee_bps <= 5_000, KsusdError::InvalidParams);
    require!(params.liquidity_buffer_bps <= 5_000, KsusdError::InvalidParams);
    // The raw tranche is a slice OF the buffer, never larger than it. Without
    // this, a mis-set instant floor would make `spendable_idle_usdc` bind on
    // the instant limb and silently strand deployable capital.
    require!(
        params.instant_buffer_bps <= params.liquidity_buffer_bps,
        KsusdError::InvalidParams
    );
    require!(params.max_swap_slippage_bps <= 1_000, KsusdError::InvalidParams);
    require!(
        params.max_nav_change_bps_per_hour <= 10_000,
        KsusdError::InvalidParams
    );
    require!(
        params.consecutive_dd_settles_required >= 1,
        KsusdError::InvalidParams
    );
    // Parameter bounds (audit M finding) — mirror update_params_handler.
    require!(
        (-10_000..=10_000).contains(&params.funding_threshold_normal_bps),
        KsusdError::InvalidParams
    );
    require!(
        (1..=9_999).contains(&params.emergency_close_dd_bps),
        KsusdError::InvalidParams
    );
    require!(
        (1..=5_000).contains(&params.lst_depeg_bps),
        KsusdError::InvalidParams
    );
    require!(
        params.min_dwell_seconds <= 30 * 24 * 60 * 60,
        KsusdError::InvalidParams
    );
    require!(
        (60 * 60..=7 * 24 * 60 * 60).contains(&params.funding_max_staleness_seconds),
        KsusdError::InvalidParams
    );
    // 0 = disabled; otherwise cap at 100% (fully collateralised, 0x leverage).
    // A floor of 100 bps means the loosest enabled setting is still 99x, which
    // no venue would accept — the real bound comes from the operator's choice.
    require!(
        params.min_margin_bps == 0 || (100..=10_000).contains(&params.min_margin_bps),
        KsusdError::InvalidParams
    );
    // Cap at 20%/yr — a hurdle above that is almost certainly a units mistake.
    require!(params.hurdle_apr_bps <= 2_000, KsusdError::InvalidParams);

    let vault = &mut ctx.accounts.vault;
    let now = Clock::get()?.unix_timestamp;

    vault.admin = ctx.accounts.admin.key();
    vault.pending_admin = Pubkey::default();
    vault.bump = ctx.bumps.vault;
    vault._padding_0 = [0; 7];

    vault.usdc_mint = ctx.accounts.usdc_mint.key();
    vault.jitosol_mint = ctx.accounts.jitosol_mint.key();
    vault.ksusd_mint = ctx.accounts.ksusd_mint.key();

    vault.phoenix_trader = Pubkey::default();
    vault.phoenix_market = Pubkey::default();
    vault.phoenix_global_config = Pubkey::default();
    vault.canonical_mint = Pubkey::default();
    vault.phoenix_canonical_ata = Pubkey::default();
    vault.phoenix_perp_asset_id = 0;
    vault.phoenix_initialized = false;
    vault._padding_1 = [0; 7];

    vault.kamino_lend_reserve = Pubkey::default();
    vault.vault_lend_collateral_ata = Pubkey::default();
    vault.kamino_lending_initialized = false;
    vault._padding_lend = [0; 7];
    vault.usdc_lent_kamino = 0;

    vault.sol_oracle = Pubkey::default();
    vault.jitosol_oracle = Pubkey::default();
    vault.jito_stake_pool = Pubkey::default();
    vault.oracles_initialized = false;
    vault._padding_oracles = [0; 7];

    vault.total_shares = 0;
    vault.cached_nav_usdc = 0;
    vault.last_settle_ts = now;
    vault.last_nav_attest_ts = now;

    vault.hwm_share_price_1e9 = 1_000_000_000;
    vault.peak_share_price_1e9 = 1_000_000_000;
    vault.pending_perf_fees_usdc = 0;

    vault.position_mode = PositionMode::Idle;
    vault._padding_3 = [0; 7];
    vault.position_base_amount = 0;
    vault.usdc_margin_posted = 0;
    vault.last_mode_change_ts = now;

    vault.queue_next_id = 0;
    vault.queue_processed_through = 0;
    vault.queue_pending_usdc = 0;

    vault.liquidity_buffer_bps = params.liquidity_buffer_bps;
    vault.instant_buffer_bps = params.instant_buffer_bps;
    vault.funding_threshold_normal_bps = params.funding_threshold_normal_bps;
    vault.perf_fee_bps = params.perf_fee_bps;
    vault.min_dwell_seconds = params.min_dwell_seconds;
    vault.max_swap_slippage_bps = params.max_swap_slippage_bps;
    vault.emergency_close_dd_bps = params.emergency_close_dd_bps;
    vault.deposit_cap_usdc = params.deposit_cap_usdc;
    vault.min_request_shares = params.min_request_shares;
    vault.max_pending_queue_usdc = params.max_pending_queue_usdc;
    vault.max_nav_change_bps_per_hour = params.max_nav_change_bps_per_hour;
    vault.funding_max_staleness_seconds = params.funding_max_staleness_seconds;
    vault.consecutive_dd_settles_required = params.consecutive_dd_settles_required;
    vault.consecutive_dd_settles_observed = 0;
    vault.lst_depeg_bps = params.lst_depeg_bps;
    vault._padding_params = [0; 4];

    vault.paused = false;
    vault._padding_4 = [0; 7];

    // THE KEEPER KEY RUNS HOT. It lives in the keeper's process environment so it
    // can sign every tick; the admin key is meant to be cold and rarely touched.
    // If they are the same key, reaching the keeper's host is the same as holding
    // admin — parameters, oracles, wind-down — and the whole key separation the
    // deployment is built on becomes notional.
    //
    // This is enforced HERE, on-chain, because the tooling defaulted the keeper
    // to the admin wallet when one environment variable was unset. Guarding only
    // in the scripts leaves every other path open, and this one is unrepeatable.
    require!(
        params.authorized_keeper != ctx.accounts.admin.key(),
        KsusdError::KeeperMustNotBeAdmin
    );
    vault.authorized_keeper = params.authorized_keeper;

    // Funding EMA bootstraps on first `settle` (last_ts == 0 sentinel).
    vault.funding_apr_smoothed_bps = 0;
    vault._padding_5 = [0; 4];
    vault.funding_smooth_last_ts = 0;

    // Absolute perp size cap, base lots. Disabled here (0) — but note it is
    // ENFORCED (`open_position.rs`, and now `rebalance_hedge`) and has simply
    // never been set, so the enforcement has never bound. It is on the launch
    // checklist to give it a real value before the first position.
    vault.max_position_base_lots = 0;
    vault.min_margin_bps = params.min_margin_bps;
    vault.hurdle_apr_bps = params.hurdle_apr_bps;
    vault.last_fee_accrual_ts = now;

    // ── Delta management ──
    // SOL-PERP is 0.01 SOL per base lot (baseLotsDecimals = 2, verified live
    // against Phoenix's snapshot). Admin can repoint it if the venue changes.
    vault.perp_base_lot_lamports = 10_000_000;
    // 25 bps. Drift is ~1.6 bps/day (jitoSOL accrues ~6.5%/yr against SOL), so
    // this fires roughly every other week — often enough that unhedged accrual
    // never becomes a material share of NAV, rarely enough that the round-trip
    // cost stays under a basis point a year.
    vault.delta_band_bps = 25;
    // Clip disabled at init: the correct ceiling is a function of the venue's
    // book depth, which the program cannot read. `npm run phoenix:capacity`
    // measures it; admin sets it before Normal mode is enabled.
    vault.max_rebalance_clip_lots = 0;
    vault.last_rebalance_ts = now;
    // Permissionless delever disabled at init. It is a real escape hatch and
    // wants a deliberate threshold, not a default — admin sets it alongside the
    // clip, once there is a position to defend.
    vault.hard_margin_floor_bps = 0;

    // ── Mint rate limit ──
    // Disabled at init. `deposit_cap_usdc` already bounds total size; the flow
    // cap is for the launch ramp specifically, so it is set deliberately rather
    // than inherited.
    vault.mint_window_seconds = 0;
    vault.mint_limit_per_window_usdc = 0;
    vault.mint_window_start_ts = now;
    vault.minted_in_window_usdc = 0;

    vault.client_order_seq = 0;

    msg!("ksUSD vault initialized");
    Ok(())
}
