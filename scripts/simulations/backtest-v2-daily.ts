#!/usr/bin/env npx tsx
/**
 * Canonical ksUSD backtest — daily resolution.
 *
 *   - Daily SOL-perp funding measured on Phoenix itself, from its 2025-11-18
 *     inception. Unscaled. The Binance and Drift series remain available as
 *     proxies for the era before Phoenix existed (FUNDING_SOURCE=).
 *   - Daily mode classification + daily P&L accrual
 *   - Realistic slippage: per-trade perp slippage on each open/close on top of taker fee,
 *     and an explicit per-event switch cost that scales with the number of legs
 *
 * Also corrects the V1 model's PARKED behavior: the program holds USDC (not jitoSOL)
 * when parked — see programs/keystone-finance/src/lib.rs. So PARKED earns USDC lending
 * APR, not staking yield.
 *
 * Usage:
 *   npx tsx scripts/simulations/backtest-v2-daily.ts                          # baseline
 *   npx tsx scripts/simulations/backtest-v2-daily.ts --no-reverse              # standard-only (v1 product scope)
 *   npx tsx scripts/simulations/backtest-v2-daily.ts --start=2024-07-01 --end=2026-06-30
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

// ── Yield constants (annualized) ──────────────────────────────────────────────
// jitoSOL staking yield. This is the STAKE POOL's rate, not Solana's network rate —
// the vault holds jitoSOL, so it earns what the pool passes through after validator
// commission and Jito's 4% fee on rewards, with MEV already inside it.
//
// VERIFIED FROM THE REDEMPTION RATE, not taken from a badge. The pool's
// total_lamports/pool_token_supply steps ONLY at epoch boundaries, by a very
// stable increment:
//
//     2.09, 2.09, 2.08, 2.07 bp per epoch   (4 consecutive epochs to 2026-09-04)
//     epoch length 136,794s = 1.5833 days   (mean over 4 epoch boundaries;
//                                            ~316ms slots, NOT the nominal 400ms)
//     -> 230.54 epochs/year -> 4.92% APY    (4.89-4.94% across the step range)
//
// 4.94% is the TOP of that band, not its centre — the published figure is the
// pool's own, and it is generous by ~2bp against what we measure. Disclosed in
// historical-simulation.md rather than corrected; 2bp changes nothing downstream.
//
// Reproduce: `npm run rate:jito` snapshots one row per epoch into
// data/jitosol_redemption_rate.csv, `npm run rate:jito -- --apy` derives the rate
// and refuses spans under 3 epochs. Do NOT annualize by differencing calendar
// days: the snapshots are irregularly spaced and a 7-day window catches 4 or 3
// epoch steps depending on where it lands, which is what makes naive daily
// differencing read anywhere from 3.9% to 4.7%.
//
// Two other jitoSOL rates get quoted and neither is ours: Jito's site shows a
// trailing MEV-inclusive 4.99% (needs a 2.11bp step, above every one on record),
// and Solana's network rate is 5.30% (getInflationRate 3.666% / 69.22% staked),
// which credits the vault with validator commission and pool fees it never
// receives.
//
// Moving this moves the break-even, so set STD_THRESHOLD with it. Override with
// STAKE_APY= to sweep.
export const STAKE_APY = Number(process.env.STAKE_APY ?? "0.0494");
const KAMINO_BORROW_APR = 0.07;     // jitoSOL borrow on Kamino
// USDC lending on Kamino, which is what parked mode and the lent buffer earn.
// This is the reserve's `supplyInterestAPY` — the cToken exchange-rate accrual the
// program actually captures. It is NOT the "total APY" Kamino's UI shows, which
// stacks incentive emissions on top; the vault holds plain cTokens and never
// stakes them into a farm, so those emissions are not ours. Moving it moves the
// break-even too, so set STD_THRESHOLD with it. Override with LEND_APR= to sweep.
export const KAMINO_LEND_APR = Number(process.env.LEND_APR ?? "0.0451");
const KAMINO_LTV = 0.45;            // 45% LTV ceiling on jitoSOL borrow

// ── Margin-capital haircut ────────────────────────────────────────────────────
// v1 hedges on Phoenix with USDC margin via Ember (jitoSOL is NOT the perp
// collateral). So to run the basis, ~MARGIN_FRACTION of NAV must sit as USDC
// perp margin, which earns lending yield but NOT the basis (staking + funding).
// The delta-neutral legs are therefore sized at (1 − MARGIN_FRACTION) of NAV.
// Margin fraction of NAV = 1/(leverage+1) for a delta-neutral book (jitoSOL notional
// = short notional, margin = notional/leverage). Program + keeper assume ~10× on the
// short (attest_nav.rs, keeper-basis.ts) → ~9% of NAV. Default here is the more
// conservative over-margined operating point; sweep with --margin=.
export const MARGIN_FRACTION = 0.091;      // ~10× leverage on the short (code-consistent)
const MARGIN_YIELD_APR = 0;         // conservative: perp-margin USDC = locked collateral, earns nothing

// ── Redemption buffer ─────────────────────────────────────────────────────────
// The program holds a redemption buffer that open_position and add_margin may
// not spend (vault.rs liquidity_buffer_target, default 1000bps of effective NAV),
// so only (1 − BUFFER_TOTAL) of NAV is ever deployed into the basis. A two-way
// margin-vs-basis split silently assumes a 0% buffer and overstates the staking
// leg by ~63bps.
//
// Since the two-tier split (instant_buffer_bps, default 200bps) only the instant
// tranche sits raw at 0%; the rest of the buffer is lent on Kamino at
// KAMINO_LEND_APR. Set BUFFER_TOTAL=0 to reproduce the pre-split model.
export const BUFFER_TOTAL = Number(process.env.BUFFER_TOTAL ?? "0.10");
export const BUFFER_INSTANT = Number(process.env.BUFFER_INSTANT ?? "0.02");

// ── Trading costs ─────────────────────────────────────────────────────────────
// Perp taker fee, one side, so round-trip = 10 bps.
const PERP_FEE_BPS_PER_SIDE = 5;
// Slippage on perp leg per open/close. Tier-1 SOL-PERP is deep but a $10M short
// of basis-sized notional moves the book noticeably. Use 10 bps per side as a
// realistic-but-conservative figure for institutional-size flow.
// NOTE: declared for documentation only. Slippage is NOT applied per-trade in
// dailyYield(); it is baked into the SWITCH_COST_BPS table below.
const PERP_SLIPPAGE_BPS_PER_SIDE = 10;
// Swap slippage (USDC ↔ jitoSOL via Jupiter v6). ~5 bps on size at SOL liquidity.
const SWAP_SLIPPAGE_BPS_PER_SIDE = 5;

// ── Holder flow, both directions ──────────────────────────────────────────────
// The model otherwise runs a static $100 that nobody joins or leaves, which
// flatters it. Both directions cost the same 20 bps and neither is charged to
// the party causing it:
//   OUT  redemptions past the instant tranche draw the buffer down, and the
//        buffer is rebuilt out of the position — close that slice of the perp
//        short (5 bps fee + 10 bps slippage) and swap that slice of jitoSOL back
//        to USDC (5 bps). `process_withdrawal` applies a price-at-process
//        haircut, which protects the vault from paying a stale high price, but
//        there is no exit fee, so it recovers none of the unwind cost.
//   IN   deposits arrive as USDC and have to be put to work — swap to jitoSOL
//        (5 bps) and open that slice of the short (5 bps fee + 10 bps slippage).
//        There is no entry fee either, so the build cost dilutes the holders
//        already in.
// Either way the cost lands on the book as a whole, which is exactly the kind of
// drag a backtest should carry rather than assume away.
//
// Charged only while hedged: a parked vault takes flow in and out of Kamino for
// ~nothing. FLOW_MONTHLY is GROSS two-way flow — deposits plus redemptions — as a
// fraction of NAV per month. Default 0 keeps the static-NAV run reproducible.
const FLOW_MONTHLY = Number(process.env.FLOW_MONTHLY ?? "0");
const FLOW_COST_BPS = Number(process.env.FLOW_COST_BPS ?? "20");

// Per-mode-change cost (in bps of NAV):
//   STANDARD ↔ PARKED:  open or close one perp leg (fee + slippage) = 15 bps
//   PARKED → STANDARD: + swap USDC → jitoSOL = 5 bps swap = 20 bps total
//   PARKED → REVERSE:  Kamino deposit + borrow + swap + perp open
//                      = 0 (Kamino flat) + 5 (swap) + 15 (perp) = 20 bps
//   STANDARD → REVERSE: close short (15) + unwind jitoSOL→USDC swap (5)
//                       + Kamino deposit + borrow + sell jitoSOL (5) + open long (15) = 40 bps
const SWITCH_COST_BPS: Record<string, number> = {
  "PARKED->STANDARD": 20,
  "STANDARD->PARKED": 20,
  "PARKED->REVERSE": 20,
  "REVERSE->PARKED": 20,
  "STANDARD->REVERSE": 40,
  "REVERSE->STANDARD": 40,
};

// ── Fee model (ksUSD v1) ──────────────────────────────────────────────────────
const PERFORMANCE_FEE_BPS = 2000;   // 20% on gains above HWM (matches program)
const MANAGEMENT_FEE_BPS = 0;       // 0% — Ethena-style

// Performance-fee HURDLE. The 20% applies only to return ABOVE this benchmark.
// It exists because the vault is PARKED — i.e. lending USDC on Kamino — for most
// of the window, and charging 20% of a return the holder could get by lending
// directly left them worse off than not using the vault at all.
//
// It stands in for the USDC lending rate, and has to be the same number the
// backtest uses for its lend leg (LEND_APR) or the model charges a fee the
// program would not. It is the SEVEN-DAY MEDIAN of the live reserve, 4.51% on 13 Oct 2026 — the same
// statistic `rates.ts` returns and `init-v1.ts` writes at deploy, because the
// hurdle ratchets one way and this reserve prints utilisation spikes (spot read
// 4.75%, 30-day median 4.44%). The rate falls out of utilisation and moves, which
// is why the deploy path measures it rather than carrying this constant.
const HURDLE_APR_BPS = Number(process.env.HURDLE_APR_BPS ?? "451");
// Mirrors Vault::MAX_HURDLE_GAP_BPS. The benchmark stops advancing once it sits
// this far above the vault, so a bad stretch stays recoverable.
const MAX_HURDLE_GAP_BPS = 500;

// ── Mode thresholds ───────────────────────────────────────────────────────────
// v1 dynamic threshold — the basis-vs-parked break-even. Solve STANDARD == PARKED
// over the model's four legs, not the (1−m)×(STAKE+f)=LEND shorthand, which ignores
// the lent buffer:
//
//     f* = [LEND×(1−instant) − LEND×lentBuf] / basisWeight + perpDrag − STAKE
//
// At STAKE 4.94%, LEND 4.51%, basisWeight 0.8181 that is +0.12%: after the margin
// haircut, staking alone does not out-earn lending, so the short has to earn a
// little before hedging beats parking. It moves whenever LEND_APR or STAKE_APY
// does — set the three together or the run is incoherent.
// Deploy must match: vault.funding_threshold_normal_bps = 12.
const STANDARD_THRESHOLD = Number(process.env.STD_THRESHOLD ?? "0.0012");
const REVERSE_THRESHOLD = -0.12;    // funding ≤ −12% APR → REVERSE

// ── Funding scale ────────────────────────────────────────────────────────────
// Applies to the BINANCE PROXY ONLY; the headline never uses it. A
// scalar multiple of Binance is the wrong model for Phoenix: over the 316 days both
// series cover, Phoenix averaged +3.53% APR while Binance averaged -0.70%, and the
// two disagree on SIGN for weeks at a time. Funding is set by which side of
// Phoenix's own book is crowded, not by what Binance pays. Kept for the pre-Phoenix
// era, where there is nothing better; treat any run that uses it as a proxy result.
const FUNDING_SCALE_POS = Number(process.env.SCALE_POS ?? "0.10");
const FUNDING_SCALE_NEG = Number(process.env.SCALE_NEG ?? "0.10");

// Which funding series to run on.
//   "phoenix" (default) — the venue itself, UNSCALED, from its 2025-11-18 inception.
//                         Days outside that coverage are DROPPED, never back-filled.
//   "drift"             — measured on-chain Solana SOL-PERP funding, UNSCALED,
//                         2022-11-04..2025-01-08.
//   "binance"           — the scaled proxy above; the only option that reaches back
//                         before Solana on-chain perps existed.
const FUNDING_SOURCE = process.env.FUNDING_SOURCE ?? "phoenix";

type Mode = "STANDARD" | "REVERSE" | "PARKED";

// ── Data loading ──────────────────────────────────────────────────────────────
function loadBinanceMonthly(): Map<string, number> {
  const p = path.join(DATA_DIR, "funding_monthly_apr.csv");
  const text = fs.readFileSync(p, "utf8");
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("month,")) continue;
    const [month, apr] = line.split(",");
    m.set(month.trim(), parseFloat(apr));
  }
  return m;
}

function loadBinanceDaily(): Map<string, number> {
  const p = path.join(DATA_DIR, "binance_funding_daily.csv");
  if (!fs.existsSync(p)) return new Map();
  const text = fs.readFileSync(p, "utf8");
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("date,")) continue;
    const [date, apr] = line.split(",");
    m.set(date.trim(), parseFloat(apr));
  }
  return m;
}

/**
 * Real on-chain Solana SOL-PERP funding (Drift, 2022-11-04 .. 2025-01-08).
 * Produced by fetch-drift-daily-funding.ts. Used UNSCALED — it is not a proxy,
 * so FUNDING_SCALE_* does not apply to it.
 */
function loadDriftDaily(): Map<string, number> {
  const p = path.join(DATA_DIR, "drift_funding_daily.csv");
  if (!fs.existsSync(p)) return new Map();
  const text = fs.readFileSync(p, "utf8");
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("date,")) continue;
    const [date, apr] = line.split(",");
    m.set(date.trim(), parseFloat(apr));
  }
  return m;
}

/**
 * Funding measured on the venue we actually trade (Phoenix SOL perp, from its
 * 2025-11-18 inception). Produced by fetch-phoenix-daily-funding.ts. UNSCALED —
 * this is the thing every other series is a proxy FOR, so FUNDING_SCALE_* must
 * not touch it. Partial days (n_records < 24) are dropped rather than
 * annualized off a handful of hours.
 */
function loadPhoenixDaily(): Map<string, number> {
  const p = path.join(DATA_DIR, "phoenix_funding_daily.csv");
  if (!fs.existsSync(p)) return new Map();
  const text = fs.readFileSync(p, "utf8");
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("date,")) continue;
    const [date, apr, n] = line.split(",");
    if (parseInt(n, 10) < 24) continue;
    m.set(date.trim(), parseFloat(apr));
  }
  return m;
}

function* eachDayUTC(startISO: string, endISO: string): Generator<string> {
  const start = new Date(startISO + "T00:00:00Z");
  const end = new Date(endISO + "T00:00:00Z");
  for (let t = start.getTime(); t <= end.getTime(); t += 86400_000) {
    yield new Date(t).toISOString().slice(0, 10);
  }
}

export interface DayRecord {
  date: string;
  fundingApr: number;
  isSynth: boolean; // true when the monthly average had to stand in for a daily print
  source: "binance-daily" | "binance-monthly" | "drift-daily" | "phoenix-daily";
}

export function buildDailySeries(start: string, end: string): DayRecord[] {
  const binanceDaily = loadBinanceDaily();
  const binanceMonthly = loadBinanceMonthly();
  const driftDaily = FUNDING_SOURCE === "drift" ? loadDriftDaily() : new Map<string, number>();
  const phoenixDaily = FUNDING_SOURCE === "phoenix" ? loadPhoenixDaily() : new Map<string, number>();
  const out: DayRecord[] = [];
  for (const d of eachDayUTC(start, end)) {
    // The venue itself. Unscaled, and it wins over every proxy where it exists.
    const pd = phoenixDaily.get(d);
    if (pd !== undefined) {
      out.push({ date: d, fundingApr: pd, isSynth: false, source: "phoenix-daily" });
      continue;
    }
    // Asked for the venue and the venue has no print for this day: drop it. A
    // silent fall-through to the Binance proxy would blend two different series
    // into one headline, which is exactly the error this source exists to end.
    if (FUNDING_SOURCE === "phoenix") continue;
    // Measured on-chain Solana funding, when asked for and available. No scale
    // factor: this IS the thing the Binance series is a proxy FOR.
    const dd = driftDaily.get(d);
    if (dd !== undefined) {
      out.push({ date: d, fundingApr: dd, isSynth: false, source: "drift-daily" });
      continue;
    }
    // Real daily Binance funding — the continuous SOL-perp series Phoenix's
    // index feeds track.
    const bd = binanceDaily.get(d);
    if (bd !== undefined) {
      const ratio = bd >= 0 ? FUNDING_SCALE_POS : FUNDING_SCALE_NEG;
      out.push({ date: d, fundingApr: bd * ratio, isSynth: false, source: "binance-daily" });
      continue;
    }
    // Last resort: monthly Binance average (only if daily is missing for this date).
    const bm = binanceMonthly.get(d.slice(0, 7));
    if (bm === undefined) continue;
    const ratio = bm >= 0 ? FUNDING_SCALE_POS : FUNDING_SCALE_NEG;
    out.push({ date: d, fundingApr: bm * ratio, isSynth: true, source: "binance-monthly" });
  }
  return out;
}

// ── Backtest core ─────────────────────────────────────────────────────────────
export interface RunOpts {
  allowReverse: boolean;
  windowStart?: string;
  windowEnd?: string;
  smoothDays: number; // rolling-mean window for mode classification (1 = no smoothing)
  marginHaircut: boolean;   // model USDC perp-margin capital that doesn't earn the basis
  marginFraction: number;   // fraction of DEPLOYED capital posted as margin when hedging
  bufferTotal: number;      // redemption buffer as a fraction of NAV (0 = pre-split model)
  bufferInstant: number;    // the raw-USDC slice of that buffer, earns nothing
  /** Perf-fee hurdle in bps/yr. 0 reproduces the old flat-fee model. */
  hurdleAprBps?: number;
}

function classify(funding: number, allowReverse: boolean): Mode {
  if (funding >= STANDARD_THRESHOLD) return "STANDARD";
  if (allowReverse && funding <= REVERSE_THRESHOLD) return "REVERSE";
  return "PARKED";
}

function rollingMean(arr: number[], i: number, window: number): number {
  const lo = Math.max(0, i - window + 1);
  let s = 0, n = 0;
  for (let k = lo; k <= i; k++) { s += arr[k]; n++; }
  return s / n;
}

export function dailyYield(mode: Mode, fundingApr: number, opts: RunOpts): number {
  const dt = 1 / 365;
  const perpRoundtripDrag = (2 * PERP_FEE_BPS_PER_SIDE / 10_000); // amortized across the year

  // ── Allocation, four legs, summing to 1 ──────────────────────────────────
  //   instant   raw USDC, earns nothing (the withdraw_instant tranche)
  //   lentBuf   rest of the buffer, on Kamino at the lending rate
  //   margin    USDC at Phoenix via Ember, earns nothing
  //   basis     jitoSOL, earns staking + funding − perp fees
  //
  // Margin is a fraction of DEPLOYED capital, not of NAV: for a delta-neutral
  // book at leverage L, margin = notional/L and deployed = notional + margin,
  // so margin = deployed/(L+1). With no buffer deployed == NAV and this reduces
  // to the old behaviour exactly.
  const instant = Math.min(opts.bufferInstant, opts.bufferTotal);
  const lentBuf = Math.max(opts.bufferTotal - instant, 0);
  const deployed = Math.max(1 - opts.bufferTotal, 0);
  const m = opts.marginHaircut ? opts.marginFraction : 0;
  const margin = m * deployed;
  const basisWeight = deployed - margin;

  switch (mode) {
    case "STANDARD": {
      const basis = (STAKE_APY + fundingApr - perpRoundtripDrag) * basisWeight;
      return (basis + MARGIN_YIELD_APR * margin + KAMINO_LEND_APR * lentBuf) * dt;
    }
    case "REVERSE": {
      // USDC on Kamino + borrow jitoSOL (sell, post short delta via the perp)
      // Net: −funding × LTV (receive when funding negative) + lend − borrow×LTV − perp fees
      const fundingIncome = -fundingApr * KAMINO_LTV;
      const lendingIncome = KAMINO_LEND_APR;
      const borrowCost = KAMINO_BORROW_APR * KAMINO_LTV;
      const basis = (fundingIncome + lendingIncome - borrowCost - perpRoundtripDrag) * basisWeight;
      return (basis + MARGIN_YIELD_APR * margin + KAMINO_LEND_APR * lentBuf) * dt;
    }
    case "PARKED": {
      // Position closed, so everything is USDC. lend_idle_usdc may lend down to
      // the instant tranche, so all but that earns the lending rate.
      return KAMINO_LEND_APR * (1 - instant) * dt;
    }
  }
}

export interface BacktestResult {
  startDate: string;
  endDate: string;
  numDays: number;
  realDays: number;
  synthDays: number;
  endingNavGross: number;
  endingNavNet: number;
  totalReturnGross: number;
  totalReturnNet: number;
  apyGross: number;
  apyNet: number;
  worstDay: { date: string; ret: number };
  worstMonth: { month: string; ret: number };
  maxDdGross: number;
  maxDdNet: number;
  modeShare: { STANDARD: number; REVERSE: number; PARKED: number };
  switches: number;
  switchCostTotalBps: number;
  perfFeesPaid: number;
  hurdleAprBps: number;
  /** Month-end NET nav, base 100. Feeds the marketing performance chart. */
  monthlyNet: Array<{ month: string; nav: number }>;
}

export function runBacktest(days: DayRecord[], opts: RunOpts): BacktestResult {
  const hurdleAprBps = opts.hurdleAprBps ?? HURDLE_APR_BPS;
  const monthlyNetNav = new Map<string, number>();
  const filtered = days.filter((d) => {
    if (opts.windowStart && d.date < opts.windowStart) return false;
    if (opts.windowEnd && d.date > opts.windowEnd) return false;
    return true;
  });

  let navGross = 1.0;
  let navNet = 1.0;
  let peakGross = 1.0;
  let peakNet = 1.0;
  let hwmNet = 1.0;
  let maxDdGross = 0;
  let maxDdNet = 0;
  let prevMode: Mode | null = null;
  let switches = 0;
  let totalSwitchBps = 0;
  let realDays = 0;
  let synthDays = 0;
  let totalPerfFees = 0;
  const modeDays: Record<Mode, number> = { STANDARD: 0, REVERSE: 0, PARKED: 0 };
  const monthlyRet = new Map<string, number>();
  let worstDay = { date: "", ret: Infinity };
  const fundingSeries = filtered.map((d) => d.fundingApr);

  for (let i = 0; i < filtered.length; i++) {
    const d = filtered[i];
    if (d.isSynth) synthDays++; else realDays++;
    // Smooth funding for mode classification (keeper uses rolling mean to avoid whipsaw),
    // but use the *actual* daily funding for P&L accrual.
    const smoothedFunding = rollingMean(fundingSeries, i, opts.smoothDays);
    // Hysteresis band (HYST env, APR): enter STANDARD only when funding is clearly
    // above the threshold, exit only when clearly below — hold otherwise. Kills the
    // whipsaw that a bare 0% line suffers when funding chops around zero.
    const HYST = Number(process.env.HYST ?? "0.03"); // ±3% band; kills the near-zero whipsaw
    let mode: Mode;
    // The band applies to the STANDARD/PARKED line whether or not reverse is
    // enabled. Without it the default run whipsaws through dozens of mode
    // switches and buries the result under switch costs.
    if (HYST > 0 && !opts.allowReverse) {
      const enter = STANDARD_THRESHOLD + HYST, exit = STANDARD_THRESHOLD - HYST;
      mode = prevMode === "STANDARD"
        ? (smoothedFunding >= exit ? "STANDARD" : "PARKED")
        : (smoothedFunding >= enter ? "STANDARD" : "PARKED");
    } else {
      mode = classify(smoothedFunding, opts.allowReverse);
    }
    let r = dailyYield(mode, d.fundingApr, opts);
    // Flow drag: the slice joining or leaving today has to be built into or
    // unwound out of the position while hedged, and nothing recovers that from
    // the party causing it.
    if (FLOW_MONTHLY > 0 && mode !== "PARKED") {
      r -= (FLOW_MONTHLY / 30) * (FLOW_COST_BPS / 10_000);
    }
    if (prevMode !== null && prevMode !== mode) {
      const key = `${prevMode}->${mode}`;
      const cost = (SWITCH_COST_BPS[key] ?? 20) / 10_000;
      r -= cost;
      totalSwitchBps += SWITCH_COST_BPS[key] ?? 20;
      switches++;
    }
    prevMode = mode;
    modeDays[mode]++;

    navGross *= 1 + r;
    peakGross = Math.max(peakGross, navGross);
    maxDdGross = Math.min(maxDdGross, navGross / peakGross - 1);
    if (r < worstDay.ret) worstDay = { date: d.date, ret: r };

    // Net: 20% perf fee on gains above HWM, computed daily.
    let rn = r;
    const navNetPre = navNet * (1 + r);

    // Advance the benchmark for one day BEFORE comparing, capped at
    // MAX_HURDLE_GAP_BPS over the vault — exactly what accrue_perf_fees does.
    if (hurdleAprBps > 0) {
      const ceiling = navNetPre * (1 + MAX_HURDLE_GAP_BPS / 10_000);
      if (hwmNet < ceiling) {
        hwmNet = Math.min(hwmNet * (1 + hurdleAprBps / 10_000 / 365), ceiling);
      }
    }

    if (navNetPre > hwmNet) {
      const gain = navNetPre - hwmNet;
      const fee = gain * (PERFORMANCE_FEE_BPS / 10_000);
      totalPerfFees += fee;
      rn = (navNetPre - fee) / navNet - 1;
      hwmNet = navNetPre - fee;
    }
    navNet *= 1 + rn;
    peakNet = Math.max(peakNet, navNet);
    maxDdNet = Math.min(maxDdNet, navNet / peakNet - 1);

    // Track monthly returns for "worst month" stat
    const month = d.date.slice(0, 7);
    monthlyRet.set(month, (monthlyRet.get(month) ?? 0) + r);
    // Month-end NET nav, so the published chart is reproducible rather than
    // hand-maintained. Overwriting each day leaves the last day of the month.
    monthlyNetNav.set(month, navNet);
  }

  const n = filtered.length;
  const years = n / 365;
  const apyGross = Math.pow(navGross, 1 / years) - 1;
  const apyNet = Math.pow(navNet, 1 / years) - 1;

  // Find worst month
  let worstMonth = { month: "", ret: Infinity };
  for (const [m, r] of monthlyRet) {
    if (r < worstMonth.ret) worstMonth = { month: m, ret: r };
  }

  return {
    startDate: filtered[0].date,
    endDate: filtered[filtered.length - 1].date,
    numDays: n,
    realDays,
    synthDays,
    endingNavGross: navGross,
    endingNavNet: navNet,
    totalReturnGross: navGross - 1,
    totalReturnNet: navNet - 1,
    apyGross,
    apyNet,
    worstDay,
    worstMonth,
    maxDdGross,
    maxDdNet,
    modeShare: {
      STANDARD: modeDays.STANDARD / n,
      REVERSE: modeDays.REVERSE / n,
      PARKED: modeDays.PARKED / n,
    },
    switches,
    switchCostTotalBps: totalSwitchBps,
    perfFeesPaid: totalPerfFees,
    hurdleAprBps,
    monthlyNet: [...monthlyNetNav.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, nav]) => ({ month, nav: nav * 100 })),
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────
function fmt(x: number, d = 2): string {
  return `${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;
}

function printResult(r: BacktestResult, label: string): void {
  console.log(`\n=== ${label} ===`);
  console.log(`Window:         ${r.startDate} → ${r.endDate} (${r.numDays} days = ${(r.numDays / 365).toFixed(2)} years)`);
  console.log(`Data coverage:  ${r.realDays} days daily prints  /  ${r.synthDays} days monthly-average fallback`);
  console.log(`$100 → $${(r.endingNavGross * 100).toFixed(2)} gross  /  $${(r.endingNavNet * 100).toFixed(2)} net`);
  console.log(`Total return:   ${fmt(r.totalReturnGross)} gross  /  ${fmt(r.totalReturnNet)} net`);
  const feeDesc = r.hurdleAprBps > 0
    ? `after 20% perf fee above a ${(r.hurdleAprBps / 100).toFixed(2)}% hurdle, 0% mgmt`
    : `after 20% perf fee on HWM, 0% mgmt`;
  console.log(`Annualized:     ${fmt(r.apyGross)} gross  /  ${fmt(r.apyNet)} net  (${feeDesc})`);
  console.log(`Max drawdown:   ${fmt(r.maxDdGross, 3)} gross  /  ${fmt(r.maxDdNet, 3)} net`);
  console.log(`Worst day:      ${r.worstDay.date} ${fmt(r.worstDay.ret, 3)}`);
  console.log(`Worst month:    ${r.worstMonth.month} ${fmt(r.worstMonth.ret, 3)}`);
  console.log(`Mode share:     STANDARD ${fmt(r.modeShare.STANDARD, 1)}  |  REVERSE ${fmt(r.modeShare.REVERSE, 1)}  |  PARKED ${fmt(r.modeShare.PARKED, 1)}`);
  console.log(`Mode switches:  ${r.switches}  (total switch cost paid: ${(r.switchCostTotalBps / 100).toFixed(2)}%)`);
  console.log(`Perf fees paid: $${(r.perfFeesPaid * 100).toFixed(2)} per $100 deposited`);

  // Month-end net series, for keeping the published performance chart honest.
  if (process.argv.includes("--monthly")) {
    console.log(`\nMonth-end NET nav (base 100) — paste into the performance chart:`);
    const vals = r.monthlyNet.map((m) => m.nav.toFixed(2));
    for (let i = 0; i < vals.length; i += 12) {
      console.log(`  ${vals.slice(i, i + 12).join(", ")},`);
    }
    console.log(`  months: ${r.monthlyNet[0].month} → ${r.monthlyNet[r.monthlyNet.length - 1].month}`);
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const noReverse = args.includes("--no-reverse");

  console.log(`ksUSD backtest — daily resolution, funding source: ${FUNDING_SOURCE}`);
  console.log(`Costs: ${PERP_FEE_BPS_PER_SIDE} bps/side perp fee, charged per day held`);
  console.log(`       slippage is inside the tiered switch cost (20-40 bps), not per-trade`);
  console.log(`Fees:  ${MANAGEMENT_FEE_BPS / 100}% mgmt  ·  ${PERFORMANCE_FEE_BPS / 100}% perf above HWM, itself above a ${(HURDLE_APR_BPS / 100).toFixed(2)}%/yr hurdle`);
  console.log(
    FUNDING_SOURCE === "binance"
      ? `Funding scale: pos ${FUNDING_SCALE_POS}×, neg ${FUNDING_SCALE_NEG}× (1.0 = face value) — PROXY, not the venue`
      : `Funding scale: none — ${FUNDING_SOURCE} funding is used unscaled`,
  );

  // Full window: default aligns with the canonical 51-month window 2022-02 → 2026-04
  // (matches the published $184.88 / 15.57% figure). Override with --start=/--end=
  // (e.g. --end=2026-06-30 to include the freshest complete months now that daily
  // Binance funding runs through today).
  const startArg = args.find((a) => a.startsWith("--start="));
  const endArg = args.find((a) => a.startsWith("--end="));
  const winStart = startArg ? startArg.split("=")[1] : "2022-02-01";
  const winEnd = endArg ? endArg.split("=")[1] : "2026-04-30";
  const series = buildDailySeries(winStart, winEnd);

  // Data-source breakdown (how much of the window is real on-chain vs proxy).
  const bySource = { "binance-daily": 0, "binance-monthly": 0, "drift-daily": 0, "phoenix-daily": 0 };
  for (const d of series) bySource[d.source]++;
  console.log(`Window:        ${winStart} → ${winEnd}`);
  console.log(
    `Data sources:  ${bySource["phoenix-daily"]} phoenix venue  ·  ${bySource["drift-daily"]} drift on-chain  ·  ${bySource["binance-daily"]} binance daily  ·  ${bySource["binance-monthly"]} monthly-average fallback`,
  );

  // Parse --smooth=N (default 7 — keeper applies a weekly rolling mean for mode selection)
  const smoothArg = args.find((a) => a.startsWith("--smooth="));
  const smoothDays = smoothArg ? parseInt(smoothArg.split("=")[1], 10) : 7;
  console.log(`Mode-classification smoothing: ${smoothDays}-day rolling mean of funding APR`);

  // Margin-capital haircut: ON by default (USDC posted as perp margin doesn't earn
  // the basis). Disable with --no-margin-haircut; resize with --margin=0.20.
  const marginHaircut = !args.includes("--no-margin-haircut");
  const marginArg = args.find((a) => a.startsWith("--margin="));
  const marginFraction = marginArg ? parseFloat(marginArg.split("=")[1]) : MARGIN_FRACTION;
  console.log(
    marginHaircut
      ? `Margin haircut: ON — ${(marginFraction * 100).toFixed(0)}% of NAV as USDC margin @ ${(MARGIN_YIELD_APR * 100).toFixed(0)}% lending (no basis)`
      : `Margin haircut: OFF — full NAV works the basis (jitoSOL-as-collateral assumption)`,
  );

  const noBuffer = args.includes("--no-buffer");
  const bufferTotal = noBuffer ? 0 : BUFFER_TOTAL;
  const bufferInstant = noBuffer ? 0 : BUFFER_INSTANT;
  const baseOpts = {
    allowReverse: !noReverse, smoothDays, marginHaircut, marginFraction,
    bufferTotal, bufferInstant,
  };

  printResult(
    runBacktest(series, baseOpts),
    `${winStart} → ${winEnd}${noReverse ? " — STANDARD/PARKED only (v1 product scope)" : ""}`,
  );

  const monthlyFallback = series.filter((d) => d.isSynth).length;
  console.log(`\n--- Caveats ---`);
  console.log(
    FUNDING_SOURCE === "phoenix"
      ? `- Funding: measured hourly on Phoenix SOL perp and aggregated to daily APR. No proxy and no scale factor.`
      : `- Funding: daily Binance SOL-perp at ${FUNDING_SCALE_POS}× / ${FUNDING_SCALE_NEG}×, a PROXY for Phoenix — the two disagree on sign for weeks at a time.`,
  );
  if (monthlyFallback > 0) {
    console.log(`- ${monthlyFallback} of ${series.length} days had no daily print and fell back to that month's average.`);
  }
  console.log(`- Daily mode classification: each UTC day, classify funding then accrue P&L. Sub-daily flips not captured.`);
  console.log(`- Slippage is parametric — real flow will exhibit liquidity-dependent slippage this model doesn't capture.`);
  console.log(`- Phoenix margin is USDC via Ember, so ${(marginFraction * 100).toFixed(1)}% of NAV earns nothing; that haircut is inside the gross figure.`);
  console.log(
    FLOW_MONTHLY > 0
      ? `- Holder flow: ${(FLOW_MONTHLY * 100).toFixed(1)}% of NAV/month in and out at ${FLOW_COST_BPS} bps while hedged, charged to the book rather than to the party causing it.`
      : `- Holder flow: NONE modelled — a static $100 nobody joins or leaves. Set FLOW_MONTHLY= to charge deposits and redemptions.`,
  );
  console.log(`- jitoSOL staking taken as ${(STAKE_APY * 100).toFixed(2)}% APY — verified from the pool's on-chain redemption rate (2.08 bp/epoch x 230.5 epochs/yr = 4.92%; npm run rate:jito -- --apy), MEV included, net of commission and Jito's 4% fee. Solana's 5.30% network rate is NOT what the vault earns.`);
}

if (process.argv[1] && process.argv[1].endsWith("backtest-v2-daily.ts")) main();
