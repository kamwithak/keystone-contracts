# Keystone Finance — Product & Technical Requirements Specification

**Version:** 0.6
**Date:** October 2026
**Working Product Name:** Keystone Finance
**Token Name:** `ksUSD` (locked)
**Category:** hedged staking yield / carry coordination layer

---

For what is proven today see **`MAINNET_READINESS.md`**; for the ordered path to mainnet see **`MAINNET_LAUNCH_RUNBOOK.md`**. Every backtest figure here is the canonical 316-day window (2025-11-19 → 2026-09-30) in [`gitbook/reference/historical-simulation.md`](../gitbook/reference/historical-simulation.md).

---

## 0. Positioning & Architecture

### Public narrative

> **Keystone Finance is the carry coordination layer for Solana.**
>
> *Product-surface subtitle:* Solana staking yield, hedged.

One sentence. Depositors deposit USDC, hold `ksUSD`, earn. Underneath, the vault earns jitoSOL staking yield with SOL's price hedged away on Phoenix, collects funding on the short when it is positive, and lends idle USDC on Kamino, all rolled into a single share price.

### What the vault actually does

The vault has one job: **earn jitoSOL staking yield with SOL price risk hedged to near zero.** It holds jitoSOL unlevered as the spot leg and shorts SOL-PERP at 1x notional on Phoenix Perps, with USDC posted as perp margin via the Ember program. Delta-hedged by design — near zero, not zero: the spot leg is jitoSOL while the short is SOL-PERP, so the legs only cancel while the jitoSOL/SOL ratio holds, and delta drifts between rebalances. No LST is ever posted as perp collateral.

**Staking is the steady leg; funding is the volatile one.** The jitoSOL leg is ~4.0% of NAV/yr while hedged. On the 316-day backtest window funding is the larger marginal leg (267 bps against staking's 199), and funding alone (5.20%) beats lending.

That lead comes mostly from September 2026 (+22% funding), the venue's best month on record. Ending a month earlier gives 5.86% net rather than 7.19%, so don't extrapolate. Funding averaged +3.49% APR over the window and swung from −14% to +22% by month.

The short is there to hedge price risk to near zero. That is why the mode threshold is derived from the staking-vs-lending spread: at the 4.51% lending rate the short must earn at least +0.12% before hedging beats parking. When funding doesn't clear the bar, the position closes and capital sits in USDC lending until it does.

v1 runs two modes, **normal basis** and **parked**, picked automatically by the funding signal against a **dynamic threshold** (below). There is no reverse mode: it was designed and removed from the program, because Phoenix's funding is long-biased and parking already covers negative funding.

### Yield sources

Per $100 a year on the backtest window:

| Source | Active when | On the backtest window |
|---|---|---|
| Phoenix SOL-PERP funding | Normal basis (the vault is on the receive side of the short) | +$7.10 while hedged (+8.68% on hedged days); marginal 267 bps |
| jitoSOL staking | Normal basis (jitoSOL held unlevered as spot leg) | +$4.04 while hedged (4.94% on 81.8% of NAV); marginal 199 bps |
| USDC lending (Kamino) | Buffer + reserve fund + parked mode | +$0.36 on the lent buffer while hedged; 4.42% on all capital while parked (42.1% of days) |

### Side concerns

- **Insurance / reserve fund:** grows from a small skim of performance fees; sits in USDC lending continuously
- **Liquidity buffer:** 10% of NAV in USDC for instant redemptions (default; configurable); sits in USDC lending while waiting
- **Hedge adjustments:** resize / rebalance the perp short to maintain the hedge

These aren't separate engines or layers. They're things the same vault does as part of its job.

---

## 1. Executive Summary

Keystone Finance is the carry coordination layer for Solana, and `ksUSD` is the vault share it issues. Users deposit USDC and receive `ksUSD`, a non-pegged, share-priced receipt token representing a pro-rata claim on protocol NAV.

The vault generates yield from a delta-hedged basis position on Phoenix Perps (jitoSOL held unlevered as the spot leg, USDC posted as perp margin via the Ember program) plus conservative USDC lending on any capital not actively in the trade. v1 runs two modes:

1. **Normal basis:** long jitoSOL (unlevered spot) + short SOL-PERP on Phoenix, USDC margin via Ember (positive funding regimes);
2. **Parked:** USDC in Kamino lending (dead-zone funding); on-chain mode is `PositionMode::Idle`.

The reserve fund and the lent 8% of the liquidity buffer sit in USDC lending continuously; only the 2% raw instant-redemption tranche earns nothing.

The product is not positioned as an onchain hedge fund. The intended category is hedged staking yield, treasury asset, and collateral primitive for Solana.

---

## 2. Core Thesis

Solana has deepening stablecoin usage, active perp markets, liquid staking primitives, and increasingly mature DeFi infrastructure, but it lacks a canonical Solana-native way to hold the network's own staking yield in dollars.

Keystone aims to become the default place to hold Solana's staking yield in dollar form.

The protocol should eventually support:

* treasury allocation;
* collateral usage in lending markets;
* LP pairing;
* wallet integrations;
* market-maker capital efficiency;
* protocol reserve management.

---

## 3. Product Definition

### 3.1 User-Facing Product

Users deposit USDC and receive ksUSD: Solana staking yield, hedged.

Initial product:

> Deposit USDC. Receive `ksUSD`. Earn Solana-native staking and carry yield through a delta-hedged system.

### 3.2 Technical Product

`ksUSD` is a transferable receipt/share token representing a pro-rata claim on Keystone protocol NAV.

The protocol maintains a portfolio of:

* stablecoin collateral;
* Solana LST exposure;
* perp hedge positions;
* accrued funding and staking yield;
* reserve fund balances.

### 3.3 Non-Goals for V1

V1 should not include:

* Alpha / Neutral / Defense public sleeves;
* discretionary directional exposure;
* multi-strategy allocation UI;
* liquidation-alpha strategies;
* complex regime switching;
* multi-asset deposits beyond USDC;
* high leverage;
* aggressive APY targeting.

---

## 4. Target Users

### 4.1 Primary Users

* Solana DeFi users holding idle USDC;
* traders seeking productive collateral;
* DAOs seeking treasury yield;
* protocols seeking yield-bearing collateral integrations;
* market makers seeking capital-efficient treasury parking.

### 4.2 Secondary Users

* wallets and portfolio apps;
* stablecoin infrastructure providers;
* lending protocols;
* LPs and liquidity managers;
* institutional allocators evaluating Solana-native yield.

---

## 5. Product Requirements

## 5.1 Deposits

### Requirement

Users must be able to deposit USDC into the Keystone vault and receive `ksUSD` based on current NAV.

### Details

* Deposit asset: USDC only for V1.
* Minted amount calculated using current share price.
* Deposits should be subject to global caps during private beta.
* Deposits may be paused by emergency controls.
* Large deposits may be queued or rate-limited to avoid hedge slippage.

### Formula

```text
ksUSD_minted = USDC_deposit / current_share_price
```

---

## 5.2 Redemptions

### Requirement

Users must be able to redeem `ksUSD` for USDC based on current NAV, subject to liquidity and risk controls.

### Details (V1 — Liquidity Buffer Model)

* Redemptions burn `ksUSD`.
* Protocol maintains an **idle USDC liquidity buffer** (10% of NAV by default; `liquidity_buffer_bps` is admin-configurable) for instant fulfillment.
* **Up to the vault's idle USDC** (the 2% raw tranche, refilled from the 8% lent on Kamino): instant redemption (`withdraw_instant`).
* **Beyond the buffer:** queued settlement after position unwind: user calls `request_withdrawal` to lock the share price and reserve a `WithdrawalRequest` PDA; a permissionless `process_withdrawal` crank unwinds and pays out (1–3 day settlement period TBD).
* Buffer is replenished from new deposits and from periodic profit-taking on the hedge position.
* Emergency redemption throttles exist (admin `paused` flag; queue-only mode under stress).

### Formula

```text
USDC_redeemed = ksUSD_burned * current_share_price
```

### Wind-down (terminal redemption path)

A one-way terminal mode for retiring the protocol gracefully:

* `init_wind_down` (admin / multisig) sets `PositionMode::WindDown`, permanently blocks deposits, and closes any open Phoenix / Kamino positions.
* Once positions are flat and capital is in USDC, holders call `claim_wind_down` to redeem their `ksUSD` for a pro-rata share of vault USDC at the locked share price: no queue, no FIFO, no team dependency.
* Wind-down is irreversible: the vault cannot return to Normal or Idle once entered.

---

## 5.3 Share Price / NAV Accounting

### Requirement

The protocol must maintain transparent NAV accounting.

### NAV Components

NAV should include:

* USDC collateral;
* LST mark-to-market value;
* perp unrealized PnL;
* accrued funding payments;
* accrued staking yield;
* fees payable;
* reserve fund balances;
* pending settlement balances.

### Share Price

```text
share_price = total_NAV / total_ksUSD_supply
```

### Requirements

* NAV should be calculated using reliable oracle pricing.
* NAV should be queryable onchain or through an indexed reporting layer.
* Share price should be monotonic only if no losses occur; it must be allowed to fall under stress.
* UI must clearly show that `ksUSD` is yield-bearing but not risk-free.

---

## 5.4 Yield Engine

### Requirement

The yield engine should generate returns through Solana-native carry while maintaining neutral directional exposure.

### V1 Yield Sources

1. **jitoSOL staking yield** (4.94% published pool APY, MEV included): earned whenever the vault holds jitoSOL unlevered as the spot leg (normal basis mode);
2. **Phoenix SOL-PERP funding income** (+3.49% APR mean over the backtest window, −14% to +22% by month; +8.68% on the days the vault was hedged): earned on the short leg in normal basis;
3. **USDC lending** (Kamino): earned on parked main capital, the reserve fund, and the lent part of the liquidity buffer continuously.

### Public-facing yield framing

Marketing copy describes ksUSD as:

> **Solana staking yield, hedged.**

When pressed for more detail, dashboard copy can say "yield from Solana staking, perp funding, and lending markets." Specific mechanics ("delta-hedged basis", "regime-switching", "parked mode") stay in technical docs for sophisticated readers (treasuries, DAOs, integrators).

### Strategy Flow

1. User deposits USDC.
2. Vault reserves 10% of NAV as a liquidity buffer: 2% raw USDC for instant redemptions, 8% lent on Kamino.
3. Vault accumulates reserve fund from a small skim of performance fees (held in Kamino USDC lending).
4. Remaining capital deploys on the Phoenix SOL-PERP funding signal (7-day mean, 12h dwell) against a **dynamic threshold with a ±3pp hysteresis band**:
   - **Funding clears the dynamic threshold by the band** → normal basis: USDC → jitoSOL via Jupiter V6 (held unlevered as spot leg); short SOL-PERP at 1x notional on Phoenix with USDC posted as perp margin via Ember.
   - The threshold is the point where basis carry (jitoSOL staking + funding) beats parked USDC lending net of costs: `LEND/(1−m) − STAKE + fees`. At 4.94% staking and 4.51% lending, staking alone falls just short of parked lending after the margin haircut, so the break-even is **+0.12%**. It rises when USDC lending is rich or staking falls.
   - The vault enters the short only when funding clears the threshold by the band (+3.12%) and holds until funding falls below it by the band (−2.88%); the band covers the round-trip switch cost and prevents whipsaw.
   - An **on-chain safety floor (+12 bps as shipped)** means the program never opens a short below +0.12%; the keeper computes its operational threshold from the live lending/staking spread.
   - **Otherwise** → parked (`PositionMode::Idle`): USDC in Kamino lending until funding clears the bar.
5. Vault continuously monitors delta, margin, funding, liquidation, LST depeg, venue health.
   - **Margin moves independently of the position, in one direction.** `add_margin` raises collateral at the venue without touching size, which is what makes ~10x survivable — see the liquidation-frequency analysis in the risk documentation. Two instructions resize a live position, each because it prevents a loss rather than saving a cost: **`rebalance_hedge`**, which sweeps the delta drift that accumulates as jitoSOL appreciates against SOL (~1.6 bps/day — a growing directional position, not a fee), and **`reduce_position`**, which de-levers *both* legs proportionally when idle USDC and the Kamino balance can no longer fund margin. Selling jitoSOL alone would leave the vault net short into the rally that caused the shortfall, so the two legs move together. Collateral still never falls on a short that stays the same size.
6. Vault rebalances hedge and transitions modes as conditions change.
7. Yield accrues to NAV from staking, funding, and lending.

---

## 5.5 Delta Hedging

### Requirement

The protocol must maintain approximately neutral SOL exposure.

### Target

```text
net_SOL_delta ≈ 0
```

### Delta Sources

* long SOL-equivalent exposure through LSTs;
* short SOL exposure through perpetual futures;
* USDC collateral has zero SOL delta.

### Hedge Calculation

```text
required_short_SOL = LST_SOL_equivalent_exposure
```

### Rebalance Triggers

Hedge rebalance should trigger when any of the following are true:

* delta drift exceeds `delta_band_bps` — the only trigger the program implements;
* margin ratio approaches danger zone;

### Initial Suggested Parameters

* delta drift threshold: 25 bps of NAV;
* max per-rebalance notional adjustment: configurable;
* emergency rebalance allowed under stress.

---

## 5.6 Venue Integrations

### V1 Required Integrations

| Integration | Purpose | Decision |
|---|---|---|
| **USDC SPL token** | Deposit asset, share token denomination | Standard |
| **jitoSOL** | Unlevered spot leg for normal basis | Locked: primary LST is jitoSOL (4.94% pool APY with MEV, deepest liquidity on SOL) |
| **Jupiter V6 Swap** | USDC ↔ jitoSOL spot execution | Locked |
| **Phoenix Perps** | SOL-PERP hedge venue | Locked: real two-sided funding; on-chain CLOB matching (CPI-able); USDC posted as perp margin via the Ember program |
| **Kamino Lend** | USDC lending for parked / reserve / buffer (lending only; the vault never borrows) | Locked |
| **Marginfi** | USDC lending alternative | **Not integrated.** No vault state and no CPI. Lending is Kamino-only; a second venue would be added fresh rather than from a stub |
| **Pyth** | SOL/USD oracle, jitoSOL/SOL ratio oracle, NAV pricing | Locked |

### V1 Perp Venue: Phoenix Perps

**Decision rationale** (over Jupiter Perps and others):

| Factor | Phoenix Perps | Jupiter Perps |
|---|---|---|
| Funding mechanic | Real two-sided funding (longs ↔ shorts) | Borrow-fee model (both sides pay JLP): short *pays* rather than earns |
| Short leg yield in standard basis | +3.49% APR mean funding over the backtest window, −14% to +22% by month | −5 to −30% APR borrow fee (depends on utilization) |
| Margin model | USDC posted as perp margin via the Ember program | Limited |
| Matching / CPI | On-chain CLOB matching; CPI-able | On-chain, but wrong instrument shape |
| Settlement | Hourly continuous funding | Hourly borrow fee accrual |
| Liquidity | Real but smaller | Higher TVL but wrong instrument shape |

**Phoenix is required, not preferred**, because Jupiter Perps' borrow-fee model would erase or invert the funding-leg yield for a short basis position, and Phoenix's on-chain CLOB is CPI-able with real two-sided funding.

### Future Venue Candidates (V2+)

* JTX or another Solana-native perp venue with on-chain matching and real SOL-PERP open interest. None qualified at the 2026-09-05 measurement (Mango v4's SOL-PERP open interest read 0). Venues that match off-chain or settle cross-chain break the atomic hedge and are excluded.

### Venue Abstraction Requirement

The architecture should support a venue adapter model.

Each venue adapter should expose:

```text
open_position(side, size, collateral)
close_position(position_id, size)
adjust_position(position_id, new_size)
get_position_state(position_id)
get_margin_state(position_id)
get_funding_state(position_id)
get_liquidation_price(position_id)
```

V1 can support a single venue, but the system should be designed for future multi-venue routing.

---

## 5.7 Risk Engine

### Requirement

The risk engine is core protocol infrastructure. It must protect the protocol from liquidation, excessive leverage, venue concentration, oracle issues, and redemption stress.

### Required Risk Controls

#### 1. Leverage Limits

* Max effective leverage per position.
* Max aggregate leverage across protocol.
* Conservative initial defaults.

#### 2. Liquidation Buffer

* Maintain margin significantly above liquidation threshold.
* Emergency deleveraging if buffer narrows.

#### 3. Venue Caps

* Max exposure per perp venue.
* Max open interest share per venue.
* Max dependency on one liquidity source.

#### 4. Oracle Safety

* Reject stale oracle data.
* Reject prices with excessive confidence intervals.
* Cross-check spot/perp/oracle price deviations where possible.

#### 5. LST Depeg Risk

* Monitor LST/SOL deviation.
* Cap LST concentration.
* Allow emergency rotation to USDC.

#### 6. Funding Flip Risk

* Monitor funding rate direction.
* If carry becomes unattractive, reduce exposure or enter parking mode.

#### 7. Redemption Stress

* Maintain idle liquidity buffer.
* Support redemption queues if required.
* Avoid forced unwinds under poor liquidity.

#### 8. Emergency Pause

Protocol must support emergency pause for:

* deposits;
* withdrawals;
* rebalances;
* new hedge openings;
* specific venue adapters.

---

## 5.8 Insurance / Reserve Fund

### Requirement

A portion of protocol yield should accrue to a reserve fund before full yield distribution. **Reserve capital is continuously deployed to Kamino USDC lending**. It is not held idle.

### Purpose

Reserve fund may cover:

* small hedge losses;
* execution slippage;
* oracle mismatch;
* funding volatility;
* emergency unwind costs.

### V1 Requirement

* reserve accounting must be explicit;
* reserve balance should be visible in dashboard;
* reserve usage must be governed or controlled by strict rules.

---

## 5.9 Fees

### V1 Fee Model (locked)

| Fee | Rate | Recipient | Notes |
|---|---|---|---|
| **Management** | **0%** | — | Ethena-style; no recurring drag on idle capital. Differentiates from "real money management" framing. |
| **Performance** | **20% above a hurdle set to the USDC lending rate** (`hurdle_apr_bps`, measured at deploy; 4.51%, the 7-day median on 2026-10-13) | Protocol treasury (after reserve skim) | Charged only on net-new gains above the share-price high-water mark, *and* only on the excess over the hurdle. No charge during drawdown recovery. |
| **Reserve skim** | **5% of performance fee** | Insurance / reserve fund PDA | Builds buffer for stress events. Reserve capital itself earns USDC lending APR. |
| **Redemption fee** | **0% (standard)** / variable under stress mode | — | Anti-bank-run mechanic only. Defaults to zero. |

Net to protocol treasury per $100 of yield **above the hurdle**: **$19.00** (20% × $100 = $20, less the 5% skim of $1.00 to the reserve).

**Why the hurdle exists.** The vault spends much of its life Parked (42.1% of days in the backtest), which is USDC lent on Kamino, something any holder can do directly. A flat 20% performance fee would leave a parked holder with 80% of the benchmark: at 4.51%, **3.61% net, 90 bps worse than not using the vault at all**.

A fee schedule that charges for underperforming the alternative isn't defensible, so `hwm_share_price_1e9` ratchets forward on its own at `hurdle_apr_bps`/yr. The rate is measured at deploy by `init-v1.ts` rather than hardcoded, adjustable via `update_params`, and capped at 2,000.

Only the excess is fee-bearing. At 7.84% gross the fee is $6.66 per $1,000 a year (20% of the 3.33 points above 4.51%) rather than $15.68. On the backtest the hurdle is worth 96 bps to the holder: a flat 20% fee would net 6.23% against the published 7.19%.

No hidden spread fees. No deposit fees. Phoenix trading fees (5 bps per side, as modeled) are paid by the vault, not separately charged to depositors.

---

## 6. System Architecture

## 6.1 Core Modules

V1 ships as a **single Anchor program**, `keystone_finance` (`programs/keystone-finance/`), with internal module separation (cheaper audit, simpler keeper, single state machine). The conceptual modules below are logical, not deployment boundaries. On-chain mode is represented by a single `PositionMode` enum in `state/vault.rs`: `Idle` (0), `Normal` (1), `WindDown` (3); value 2 is retired. ("Parked" in this PRD's user-facing prose = `PositionMode::Idle` in code.)

### 1. Vault module (`instructions/{deposit,withdraw_instant,request_withdrawal,process_withdrawal,attest_nav}.rs`)

Responsible for:

* USDC deposits with cap and pause controls;
* USDC redemptions (instant up to liquidity buffer; queued beyond via `WithdrawalRequest` PDA);
* minting/burning `ksUSD` SPL tokens;
* share price / NAV accounting (keeper-attested via `attest_nav`);
* vault-level emergency pause (`paused: bool`).

### 2. Strategy module (`instructions/{open,close,reduce}_position.rs`, `instructions/{rebalance_hedge,add_margin,settle}.rs`, `utils/{phoenix_cpi,jupiter_swap}.rs`)

Responsible for:

* funding signal: the keeper passes the current funding APR to `settle` (only the authorized keeper's value is applied), smoothed into a 7-day EMA stored as `funding_apr_smoothed_bps`;
* mode classification: `PositionMode` transitions Normal ↔ Idle driven by the smoothed rate vs `funding_threshold_normal_bps` and a `min_dwell_seconds` gate (default 12h). These are the only strategy transitions;
* Jupiter V6 swap orchestration (USDC ↔ jitoSOL on open/close of the Normal position);
* perp CPI (`utils/phoenix_cpi.rs`): register trader, post USDC margin via Ember, place the reduce-only/market order, read back the realized fill, pin the ancillary Phoenix/Ember PDAs before every CPI;
* Kamino CPI: lend/unlend only. There is no borrow path.

### 3. Lending module (`instructions/{enable_lending,lend_idle_usdc,unlend_usdc}.rs`)

Responsible for:

* Kamino USDC supply CPI (v1: the only lending venue wired);
* Reserve fund deployment to Kamino;
* Liquidity buffer deployment to Kamino;
* Parked (Idle-mode) main capital deployment to Kamino;
* Marginfi: not integrated. No vault state and no instruction handler; lending is Kamino-only.

### 4. Risk module — circuit breakers inline in `settle.rs` + `set_oracles.rs`

Responsible for:

* leverage limit enforcement;
* liquidation buffer monitoring;
* venue exposure caps;
* oracle staleness / confidence checks (Pyth);
* LST depeg detection (`lst_depeg_bps` guard in `settle`, arms permissionless `emergency_close`);
* funding flip detection (mode transitions);
* perp-venue health auto-pause on oracle divergence;
* admin emergency pause (`paused` flag set via `admin.rs`).

There is no separate `RiskMode` enum in v1: risk state is the `paused` boolean + per-circuit-breaker guards + `PositionMode::WindDown` as the terminal failsafe.

### 5. Oracle module (`oracle`)

Responsible for:

* SOL/USD via Pyth;
* jitoSOL/USD via Pyth, and the jitoSOL/SOL redemption rate read directly from the Jito stake pool (the depeg guard's reference);
* Phoenix perp mark price;
* aggregated NAV price inputs;
* staleness enforcement.

### 6. Reporting / indexer (off-chain)

Responsible for:

* historical NAV chart;
* per-source yield breakdown (staking vs funding vs USDC lending);
* mode-share statistics;
* position state dashboard;
* public analytics API.

---

## 6.2 High-Level Flow

```text
User USDC Deposit
        ↓
Vault mints ksUSD at current NAV
        ↓
Capital splits:
  ├──> Liquidity buffer (10% of NAV) → 2% raw USDC + 8% Kamino USDC lending
  ├──> Reserve fund (accumulated from perf fees) → Kamino USDC lending
  └──> Main capital → strategy mode decision (7-day funding mean, 12h dwell)
                       ├──> Normal basis (funding clears the +0.12% threshold by the band:
                       │     enter +3.12%, exit −2.88%; on-chain floor at +12):
                       │     USDC →[Jupiter V6]→ jitoSOL (unlevered spot leg)
                       │     + short SOL-PERP at 1x notional on Phoenix (USDC margin via Ember)
                       │
                       └──> Parked / PositionMode::Idle (funding below threshold):
                             USDC in Kamino lending
        ↓
Risk engine continuously monitors:
  delta, margin, funding, LST depeg, venue health, redemption stress
        ↓
Yield accrues to NAV from:
  staking yield + perp funding (Normal mode) and USDC lending APR
        ↓
ksUSD share price rises (or holds; allowed to fall under stress)
```

---

## 7. MVP Scope

### 7.1 MVP Must-Haves

**Vault layer:**
* USDC deposits (with cap + pause);
* `ksUSD` SPL token minting/burning;
* USDC redemptions: instant up to liquidity buffer (`withdraw_instant`) + queued beyond (`request_withdrawal` → `process_withdrawal` crank);
* NAV / share-price accounting (keeper-attested via `attest_nav`, bounded by per-hour change cap + oracle sanity band);
* Wind-down path (`init_wind_down` + `claim_wind_down`) for graceful protocol retirement;
* Emergency pause controls (admin `paused` flag; permissionless `emergency_close` armed by circuit breakers).

**Strategy:**
* jitoSOL acquisition via Jupiter V6 (USDC → jitoSOL on `open_position`; jitoSOL → USDC on `close_position` and `emergency_close`), held unlevered as the spot leg;
* Perp CPI surface (`utils/phoenix_cpi.rs`): register trader, Ember USDC margin deposit, market/reduce-only order, realized-fill readback, ancillary-PDA pinning;
* USDC posted as perp margin via the Ember program (no LST posted as perp collateral);
* Funding rate signal + mode classification (`PositionMode::Normal` / `Idle`), driven by smoothed 7-day funding EMA and `min_dwell_seconds`;
* Delta-hedge monitoring + rebalance triggers via `settle` keeper crank.

**Lending:**
* Kamino USDC supply / withdraw CPI (the v1 lending venue);
* Reserve fund accounting (explicit balance fields in `Vault` state);
* Liquidity buffer accounting;
* Idle-mode (parked) main capital deployment to Kamino;

**Cross-cutting:**
* Risk controls: leverage caps, oracle staleness, LST depeg guard, funding flip detection, perp-venue health auto-pause, redemption-stress handling, admin `paused` flag, terminal `WindDown` failsafe;
* Pyth oracle integration;
* Transparent dashboard (NAV history, all-APY views, per-source breakdown).

### 7.2 MVP Nice-to-Haves

* Sophisticated dashboard module (mode-share statistics, regime classification charts);
* Public REST/GraphQL API for NAV + position state;
* Simulated stress / scenario dashboard;
* Proof-of-backing page.

### 7.3 Explicitly Out of Scope for MVP (public-facing)

The MVP **public surface** must not include:

* multi-asset deposits (USDC only);
* multiple user-selectable risk profiles;
* Alpha/Neutral/Defense frontend sleeves;
* liquidation-dislocation strategy;
* governance token;
* automated lending-protocol collateral integration (handled post-launch via BD).

### 7.4 The full engine surface at launch

V1 ships a deliberately narrow engine with two modes:

* **No reverse basis.** There is no `enable_reverse` / `open_reverse` / `close_reverse` and no Kamino borrow path. Phoenix funding is long-biased, so a reverse leg would rarely have had work to do, and parking covers negative funding;
* **No LST borrowing:** the vault lends, it never borrows;
* **Funding-rate gate:** `funding_apr_smoothed_bps` (EMA) compared against `funding_threshold_normal_bps`, with the keeper's ±3pp band and a `min_dwell_seconds` per-mode hold (default 12h) as the whipsaw filters;
* **Withdrawal queue** (`request_withdrawal` + `process_withdrawal`) for redemptions beyond the liquidity buffer;
* **Wind-down** (`init_wind_down` + `claim_wind_down`) as the terminal failsafe.

**Parked mode** is the edge versus one-directional designs (Ethena / sUSDe-style): when funding inverts, ksUSD stops shorting and holds a positive lending floor instead of bleeding. That claim rests on the simplest possible mechanism, proven on a mainnet fork, with no borrow.

Marketing leads with the conversion, staking yield turned into dollar yield, because that is what the engine does. The mechanism stays in the whitepaper and dashboards; the dollar-level pitch ("deposit USDC, hold ksUSD, earn carry") is what retail sees.

---

## 8. Dashboard Requirements

The dashboard is a core trust surface. **Transparency is the moat. Show everything.**

### 8.1 Performance Display Requirements

* **All APY views** simultaneously visible:
  * trailing 7-day realized APY;
  * trailing 30-day realized APY;
  * inception-to-date realized APY;
  * current-block forward APY estimate (based on current funding rate);
  * 30-day rolling APY chart.
* **Per-source yield breakdown:**
  * staking yield contribution (jitoSOL appreciation);
  * funding income contribution (Phoenix SOL-PERP);
  * idle yield contribution (USDC lending on liquidity buffer);
  * fees/costs (Phoenix fees, slippage, swaps).
* **Full NAV history chart** (since inception, with hover tooltips showing daily share price).
* **Per-share NAV** at multiple resolutions (block-level, hourly, daily, weekly).

### 8.2 Position & Risk Display

* total TVL;
* total `ksUSD` supply;
* current share price;
* collateral composition (USDC vs jitoSOL vs hedge collateral);
* jitoSOL exposure (units + USD value);
* Phoenix perp hedge notional + entry price + unrealized PnL;
* net SOL delta (target: ≈ 0; actual: live);
* Phoenix account margin ratio;
* liquidation buffer (distance to liquidation as %);
* venue exposure (single-venue v1, but framework for multi);
* reserve fund balance;
* idle liquidity buffer balance (instant redemption capacity);
* deposit/withdraw queue status;
* operational state: `PositionMode`, `paused` flag, depeg-guard state.

---

## 9. Security Requirements

### 9.1 Smart Contract Security

* Anchor-based Solana programs;
* strict account validation;
* explicit authority checks;
* no unchecked CPI assumptions;
* replay and double-spend prevention;
* slippage limits on swaps;
* price freshness checks;
* deterministic accounting.

### 9.2 Governance / Admin Controls

V1 may use multisig control, but must be transparent.

Required controls:

* emergency pause;
* risk parameter updates;
* venue disabling;
* deposit cap updates;
* fee parameter updates;
* reserve rules;
* oracle configuration.

Recommended:

* 3-of-5 multisig once signers are added (launch is a single hardware signer);
* timelocks for non-emergency changes;
* emergency fast path for pause only;
* public changelog for parameter updates.

---

## 10. Key Metrics

### 10.1 Product Metrics

* TVL;
* `ksUSD` circulating supply;
* deposit growth;
* redemption volume;
* average holding time;
* wallet count;
* concentration by holder.

### 10.2 Financial Metrics

* realized APY;
* funding contribution;
* staking yield contribution;
* slippage cost;
* hedge PnL;
* reserve growth;
* fee revenue.

### 10.3 Risk Metrics

* net SOL delta;
* liquidation buffer;
* max drawdown;
* LST depeg exposure;
* venue concentration;
* oracle deviation events;
* emergency mode events.

### 10.4 Ecosystem Metrics

* protocol integrations;
* lending collateral adoption;
* LP depth;
* DAO treasury holders;
* wallet integrations;
* daily transfer volume.

---

## 11. Public Narrative & Positioning

### Headline narrative

> **Solana staking yield, hedged.**

Single sentence. Use this on the landing page, the social bio, every cold intro.

### Supporting framing

* monetary infrastructure;
* hedged staking yield / collateral primitive;
* Solana-native treasury asset;
* risk-managed carry layer;
* composable yield share.

### Anti-positioning (do NOT use publicly)

The protocol should **not** be presented as:

* an onchain hedge fund;
* a quant vault;
* a "multi-strategy" allocator;
* an APY-maximizing strategy product;
* a "regime-switching" carry engine;
* an Ethena killer;
* a complex multi-sleeve allocator.

The regime-switching capability is **engineering sophistication that serves the simple pitch**, not a marketing line. Sophisticated allocators (treasuries, DAOs, institutions) can read the technical docs and discover it; retail users never need to.

### Different audiences see different depth

| Audience | What they see |
|---|---|
| Retail depositors, casual users | "Solana staking yield, hedged." |
| Builders, integrators | Strategy modes, architecture, risk controls |
| Treasuries, DAOs, institutions | Parked-mode behaviour, tail-regime resilience, regime backtests, real numbers |

Simple at the front, sophisticated behind it. The product wins by being *trusted enough to hold by default*, and trust comes from simplicity at the surface, not complexity.

---

## 12. Suggested Build Phases

## Phase 0 — Research & Simulation *(complete)*

Status: **DONE**.

Deliverables:
* ✅ 316-day daily V2 backtest on Phoenix's own measured funding, unscaled (2025-11-19 → 2026-09-30): `scripts/simulations/backtest-v2-daily.ts`. The canonical v1 invocation is `npm run fund:backtest` (`--no-reverse --start=2025-11-19 --end=2026-09-30`);
* ✅ Margin model decision: USDC posted as perp margin via Ember; jitoSOL held unlevered as the spot leg (no LST posted as perp collateral);
* ✅ Two-layer architecture spec;
* ✅ Parking strategy decision (USDC lending for delta-neutrality);
* ✅ Daily backtest on **Phoenix's own measured funding**, unscaled, over every complete month the venue has existed (316 days). Result: **−0.314% max drawdown** — carried through a month in which Phoenix funding averaged −14% — with **7.19% net APY** fully loaded (20% perf fee above the measured 4.51% hurdle + margin haircut + slippage baked in). The window ends on September 2026 (+22% funding), the venue's best month on record; ending a month earlier gives 5.86%;
* ✅ This PRD.

## Phase 1 — Engineering & Devnet *(complete)*

Status: **DONE** (program is on devnet; the Phoenix/Ember perp-CPI port is complete, the perp round trip is fork-proven, and the real-Pyth build of that path landed 2026-08-23. The mainnet capability grant is agreed, and our Phoenix contact enables it after deploy).

Deliverables:

* ✅ Single-program migration from the retired Keystone Neutral dual-vault repo to `programs/keystone-finance/`: single Anchor program, single `Vault` PDA, single share mint;
* ✅ Perp CPI surface built against **Phoenix/Ember** (`utils/phoenix_cpi.rs`): register trader, post USDC margin, place order, read back the realized fill, pin ancillary PDAs. Fork-proven end to end — `register_trader` + capability grant, then `open_position` → `close_position` (base lots 0 → −1 → 0) with the Jupiter spot leg held against the short;
* ✅ Jupiter V6 swap module (`utils/jupiter_swap.rs`): USDC ↔ jitoSOL for `open_position` / `close_position`;
* ✅ Funding gate: keeper-supplied funding APR applied in `settle`, smoothed into a 7-day EMA (`funding_apr_smoothed_bps`);
* ✅ Lending module: Kamino USDC supply / withdraw CPIs (`enable_lending`, `lend_idle_usdc`, `unlend_usdc`);
* ✅ Reserve fund + liquidity buffer accounting fields in `Vault` state;
* ✅ Redemption queue: `request_withdrawal` + permissionless `process_withdrawal` crank with rent refund;
* ✅ Reverse basis removed from the program (no instructions, no borrow path);
* ✅ Wind-down path wired (`init_wind_down`, `claim_wind_down`): terminal pro-rata USDC redemption, team-independent;
* ✅ NAV attestation (`attest_nav`) with per-hour change cap + oracle sanity band;
* ✅ Circuit breakers: perp-venue health auto-pause on oracle divergence; `lst_depeg_bps` guard arming permissionless `emergency_close`;
* ✅ `ksUSD` share mint (6 decimals) live on devnet;
* 🟡 Frontend / dashboard MVP (separate `keystone-frontend` repo): NAV history, APY views, mode-share, in progress;
* ✅ Full end-to-end round-trip (deposit → Normal → Idle → withdraw) proven on a **mainnet fork** against real cloned Phoenix, Ember, Kamino and Jupiter, which makes the devnet equivalent redundant.

## Phase 2 — Audit + Mainnet (private beta) *(now)*

Closes at mainnet deploy. The Phoenix/Ember port is complete; the capability grant is agreed and enabled after deploy, so the audit is the gate.

Deliverables:

* 🟡 Single-program audit (top-tier Solana auditor: OtterSec / Sec3 / Neodyme); audit prep mostly closed per roadmap;
* Bug bounty program established;
* Mainnet deploy after the audit, with a **$500k deposit cap** (venue-derived: min(15% OI, 25% of the 30-day median daily volume));
* Perp leg gated on active margin defence: `add_margin` plus the keeper's `margin-health` duty. At ~10x a 9% adverse move exhausts the entry margin (27 of the last 730 days) and a 5% move eats about half of it (139 days). The NAV drawdown guard sees neither, because a hedged rally doesn't move NAV;
* Invite-only depositors (handpicked DAOs / protocols);
* Real Phoenix positions + real Kamino USDC lending (idle / buffer / reserve). No jitoSOL borrow in v1 — the vault lends, it never borrows;
* Public transparency dashboard (full NAV history + APY + position state);
* Operational status surface: current `PositionMode`, `paused` flag, depeg-guard state, smoothed funding APR, last-attested NAV freshness. (No 4-tier risk taxonomy; the system surfaces actual state.)

## Phase 3 — Public Launch *(months 4–6)*

Deliverables:

* Cap ramp: $5M → $25M based on real data;
* First composability listing: ksUSD accepted as collateral on Kamino Lend (target);
* Public marketing site live (already shipped, content iterations only);
* LP pool seeded (USDC ↔ ksUSD on Orca / Raydium);
* Audit results published;
* Reserve fund visible and growing.

## Phase 4 — Collateral Layer Expansion *(months 6–12)*

Deliverables:

* ksUSD accepted as collateral on Kamino + Marginfi (sequenced, not parallel);
* DAO treasury direct integrations (5+ DAOs);
* Multi-LST support (JupSOL, INF) as v1.5;
* Marginfi USDC lending venue wired (`lend_reserve_marginfi`) for opportunistic best-rate routing;
* Institutional reporting / methodology page;
* Optional: second audit pre-cap-raise above $25M.

---

## 13. Decisions Locked (V1)

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | **Product name** | **Keystone Finance** | Existing brand carry; reuses Solana-native positioning |
| 2 | **Token ticker** | **`ksUSD`** | Echoes sUSDe naming convention (signals "yield-bearing dollar share, not stablecoin"); preserves `ks` prefix continuity |
| 3 | **Yield mechanic** | **Share-price appreciation (non-rebasing)** | Composability with Marginfi/Kamino collateral; sUSDe/sDAI precedent; tax-simpler |
| 4 | **Primary LST** | **jitoSOL** | 4.94% pool APY with MEV included; deepest LST liquidity on Solana; held unlevered as the spot leg |
| 5 | **Perp venue** | **Phoenix Perps** | Real two-sided funding (Jupiter Perps uses borrow-fee model: shorts pay JLP, no funding income); USDC posted as perp margin via the Ember program; on-chain CLOB matching (CPI-able); native Solana |
| 6 | **Lending venues** | **Kamino only** | Kamino is the v1 USDC-supply / withdraw venue. No second venue has state or CPI; one would be added fresh in a later version. |
| 7 | **Strategy modes** | **Normal basis · Parked** | One vault, two modes picked automatically by the funding rate signal. Reverse basis was removed from the program: Phoenix funding is long-biased and parking covers negative funding. A single strategy state machine. |
| 8 | **Redemption model** | **Hybrid: instant up to buffer, queued beyond; wind-down terminal** | Maintain 10% idle USDC for instant redemption; queue (1–3 day settlement) for larger redemptions via `request_withdrawal` + `process_withdrawal`; `init_wind_down` + `claim_wind_down` retire the vault to pro-rata USDC, independent of the team. |
| 9 | **Liquidity buffer sizing** | **10% of NAV (default), admin-configurable via `liquidity_buffer_bps`** | Static default in v1; dynamic-by-TVL deferred (not implemented). Override available if data justifies. |
| 10 | **Redemption settlement period (queued portion)** | **1 day initial, configurable up to 3 days under stress** | Short enough for trust; long enough for unwind |
| 11 | **Fee model** | **0% management + 20% performance above HWM and the lending-rate hurdle** | Ethena-style; no idle drag; only earns when depositors beat lending |
| 12 | **Reserve fund mechanism** | **5% skim of performance fees → USDC lending** | Reserve grows from yield, not from depositor principal; reserve itself earns lending APR |
| 13 | **Initial deposit cap** | **$500k at launch → $1M → $5M → $25M** | Each tier opens when Phoenix's book can hold it under min(15% OI, 25% of 30-day median volume), not on a date |
| 14 | **Reserve ratio target** | **None — and no yield is ever withheld to build one** | A TVL-proportional target is how an insurance fund is sized, and the reserve is not one: it covers protocol-caused shortfalls, not market losses (see [fees](../gitbook/reference/fees.md#reserve-fund)). It is whatever the 5% skim in row 12 has accumulated — on the order of 2 bps of NAV a year — and it sits outside `effective_nav_usdc`, so it neither flatters the share price nor delays a distribution |
| 15 | **Target audience (launch)** | **Protocols + DAOs first** | Higher check sizes, more durable TVL, composability flywheel begins with their integrations; retail follows once collateral acceptance is live |
| 16 | **Risk communication** | **Explicit "not risk-free" labeling + transparent dashboard + operational status surface** | UI always shows actual operational state: `PositionMode` (Normal / Idle / WindDown), `paused` flag, depeg-guard armed/disarmed, smoothed funding APR, last-attested NAV freshness. Not an aspirational mode taxonomy. Documentation explains losses can occur; no implicit guarantees. |
| 17 | **Audit scope (pre-public-launch)** | **One top-tier Solana auditor (OtterSec / Sec3 / Neodyme), single Anchor program** | Single program ≈ $40–80K; second audit pre-Phase-3 if budget permits |
| 18 | **Yield communication** | **Show all APYs + NAV history** | Trailing 7d / 30d / inception APY; per-source breakdown (staking / funding / USDC lending); full NAV history chart |
| 19 | **Launch path** | **Standalone protocol; delegated perp-DEX vault not used** | A delegated perp-DEX vault's delegate authority cannot CPI Kamino/Marginfi, which breaks parked mode and the lending deployment. Must be standalone. |
| 20 | **Governance / admin** | **Squads vault with a single hardware signer at launch; 3-of-5 + 48h timelock on non-emergency changes is the target posture** | Signers can be added without changing the vault address; pause keeps an emergency fast path |

### 13.1 Still-Open (post-launch decisions)

- Multi-LST support (JupSOL, INF, fragSOL) as v1.5 expansion
- Treasury / DAO direct integration program
- ksUSD as collateral on Marginfi / Kamino (BD-led, target Q4 2026)
- LP pool seeding (USDC ↔ ksUSD on Orca/Raydium concentrated liquidity)
- Governance token plans (deferred: focus on product first)

---

## 14. Recommended Immediate Next Steps

| # | Step | Status |
|---|---|---|
| 1 | Naming + ticker locked (Keystone Finance / `ksUSD`) | ✅ Done |
| 2 | Two-layer architecture spec | ✅ Done (this PRD) |
| 3 | 316-day daily V2 backtest on Phoenix's own SOL-PERP funding | ✅ Done (`scripts/simulations/backtest-v2-daily.ts`) |
| 4 | Margin model spot-check (USDC as perp margin via Ember; jitoSOL unlevered spot leg) | ✅ Done (no LST posted as perp collateral) |
| 5 | Perp CPI integration (single-program migration off Keystone Neutral) | ✅ Done against **Phoenix/Ember** (`utils/phoenix_cpi.rs`). Fork-proven end to end: `register_trader` + the capability grant, then `open_position` → `close_position` (base lots 0 → −1 → 0) with the Jupiter spot leg. Real-Pyth build landed 2026-08-23 |
| 6 | Lending module (Kamino USDC supply CPIs; no Marginfi code) | ✅ Done |
| 7 | Wind-down + redemption queue + circuit breakers | ✅ Done |
| 8 | Devnet soak (vault live on devnet, keeper ticking); Phoenix capability grant enabled after mainnet deploy | **In progress** |
| 9 | Single-program audit (OtterSec / Sec3 / Neodyme) | **Next** (gates mainnet): prep mostly closed, not yet booked |
| 10 | Frontend / dashboard MVP (NAV history, APY views, mode-share, position state) | **In progress** (`keystone-frontend`) |
| 11 | Ecosystem conversations: Ellipsis (Phoenix), Jito, Kamino, Marginfi | **Ongoing** |

---

## 15. North Star

Keystone succeeds if `ksUSD` becomes the default way to hold Solana's staking yield in dollars.

The protocol should optimize for:

* trust;
* liquidity;
* composability;
* risk discipline;
* ecosystem alignment;
* simplicity.

The winning product is not the most complex strategy engine. The winning product is the asset that users, DAOs, traders, and protocols trust enough to hold by default.
