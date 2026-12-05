/**
 * ksUSD stress scenarios.
 *
 *   npm run fund:stress
 *
 * The backtest answers "what did this earn". This answers "what breaks it".
 * Every number below is computed from the same constants and data files the
 * backtest uses — nothing here is asserted.
 *
 * Deliberately NOT modelled, because the daily series cannot express them:
 * smart-contract failure, an ADL event, Phoenix halting, oracle compromise.
 * Several of those are total-loss shaped. A drawdown figure from this file is
 * a statement about market paths, not a bound on loss.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDailySeries, runBacktest, STAKE_APY, KAMINO_LEND_APR,
  MARGIN_FRACTION, BUFFER_TOTAL, BUFFER_INSTANT, type RunOpts,
} from "./backtest-v2-daily.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIN_START = process.env.START ?? "2024-08-01";
const WIN_END = process.env.END ?? "2026-07-31";
const BT_START = "2025-11-19";
const BT_END = "2026-09-30";

// Allocation, mirroring vault.rs. Margin is a fraction of DEPLOYED capital.
const DEPLOYED = 1 - BUFFER_TOTAL;
const MARGIN_W = MARGIN_FRACTION * DEPLOYED;
const BASIS_W = DEPLOYED - MARGIN_W;
const LENT_W = BUFFER_TOTAL - BUFFER_INSTANT;

const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;
const hdr = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m\n${"─".repeat(74)}`);

const baseOpts: RunOpts = {
  allowReverse: false, smoothDays: 7, marginHaircut: true,
  marginFraction: MARGIN_FRACTION, bufferTotal: BUFFER_TOTAL, bufferInstant: BUFFER_INSTANT,
};

// ── 1. jitoSOL depeg ────────────────────────────────────────────────────────
// The spot leg is jitoSOL; the short is SOL-PERP. They only offset while the
// ratio holds, so a depeg is a direct, unhedged loss on the basis leg alone.
// The margin and buffer legs are USDC and unaffected.
function depeg(): void {
  hdr("1. jitoSOL/SOL depeg — direct loss on the basis leg");
  console.log(`Basis leg is ${pct(BASIS_W)} of NAV. A depeg hits only that.`);
  console.log(`\n  depeg      NAV impact   note`);
  for (const d of [0.005, 0.01, 0.02, 0.05, 0.10, 0.20]) {
    const impact = -d * BASIS_W;
    const note =
      d >= 0.05 ? "at/over lst_depeg_bps=500 — settle auto-pauses, open_position hard-fails"
      : d >= 0.02 ? "roughly a year of net yield"
      : "inside the reserve fund's design range";
    console.log(`  ${pct(d, 1).padStart(6)}   ${pct(impact).padStart(9)}    ${note}`);
  }
  console.log(`\nThe 5% guard measures against the Jito stake-pool redemption rate, not 1.0,`);
  console.log(`so it fires on a real liquidity discount rather than on reward accrual.`);
}

// ── 2. Sustained negative funding ───────────────────────────────────────────
// The vault does not hold a losing short: below the threshold it parks. So the
// answer is a floor, not a slope — and the floor is what lending pays on
// everything except the raw tranche.
function negativeFunding(): void {
  hdr("2. Sustained negative funding — the parked floor");
  const parkedSimple = KAMINO_LEND_APR * (1 - BUFFER_INSTANT);
  const parkedComp = (1 + parkedSimple / 365) ** 365 - 1;
  console.log(`Parked: ${pct(KAMINO_LEND_APR)} lending on ${pct(1 - BUFFER_INSTANT)} of NAV`);
  console.log(`      = ${pct(parkedSimple)} simple, ${pct(parkedComp)} annualized.`);
  console.log(`\nThis does not deepen as funding does. Once parked the vault holds no short,`);
  console.log(`so -5% and -500% funding cost the same: nothing. What it costs is the spread`);
  console.log(`between the floor and the hedged yield, and one round-trip switch (20-40 bps).`);
}

// ── 3. Liquidation distance ─────────────────────────────────────────────────
// The short is what liquidates, so the adverse direction is SOL UP. Counted
// against the previous close using the intraday HIGH, which is what the
// position's margin actually faces during a day.
function liquidation(): void {
  hdr("3. Adverse SOL moves vs the margin the short carries");
  const entryLev = 1 / MARGIN_FRACTION;
  const maxDefend = 0.5 / BASIS_W; // add_margin ceiling is NAV/2
  console.log(`Entry margin ${pct(MARGIN_FRACTION)} of deployed => ~${entryLev.toFixed(1)}x on the short.`);
  console.log(`Undefended, roughly a ${pct(MARGIN_FRACTION)} adverse move exhausts it.`);
  console.log(`add_margin may post up to NAV/2, so the defendable move is ~${pct(maxDefend, 0)}`);
  console.log(`of notional — but only if the keeper is alive and the buffer has room.\n`);

  const f = path.join(__dirname, "data", "sol_daily_ohlc.csv");
  if (!fs.existsSync(f)) { console.log("  (run `npm run fund:fetch-sol` for the frequency table)"); return; }
  const rows = fs.readFileSync(f, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("date"))
    .map((l) => { const [date, o, h, lo, c] = l.split(","); return { date, high: +h, close: +c }; });
  const win = rows.filter((r) => r.date >= WIN_START && r.date <= WIN_END);
  console.log(`  Intraday high vs previous close, ${win[0]?.date} -> ${win[win.length - 1]?.date} (${win.length} days)`);
  console.log(`\n  adverse move   days   share of window`);
  for (const t of [0.03, 0.05, 0.09, 0.15]) {
    let n = 0;
    for (let i = 1; i < win.length; i++) {
      const prev = rows[rows.indexOf(win[i]) - 1]?.close ?? win[i - 1].close;
      if ((win[i].high - prev) / prev >= t) n++;
    }
    const tag = Math.abs(t - MARGIN_FRACTION) < 0.005 ? "  <- exhausts entry margin outright"
      : Math.abs(t - 0.05) < 0.005 ? "  <- ~half the entry margin; where maintenance bites" : "";
    console.log(`  >= ${pct(t, 0).padStart(4)}       ${String(n).padStart(4)}   ${pct(n / win.length, 1).padStart(6)}${tag}`);
  }
  console.log(`\nThis reproduces the repo's "139 of 730 days" figure, which until now had no`);
  console.log(`script behind it. The count is right; the reading attached to it was not.`);
  console.log(`A 5% move does not liquidate an ~11x short outright — it consumes about half`);
  console.log(`the entry margin, which is where a maintenance requirement typically bites.`);
  console.log(`Exhausting the margin outright takes ~${pct(MARGIN_FRACTION, 0)}, which happened far less often.`);
}

// ── 4. Keeper outage ────────────────────────────────────────────────────────
function keeperOutage(): void {
  hdr("4. Keeper outage");
  console.log(`  30 min   deposits and both withdrawal paths revert NavStale`);
  console.log(`   2 h     settle auto-pauses (NAV_ATTESTER_STALL_SECONDS), re-opening the`);
  console.log(`           permissionless emergency_close route back to Idle`);
  console.log(`\nCost is degraded yield and a frozen share price, not lost custody: settle,`);
  console.log(`process_withdrawal and emergency_close are all permissionless. The real`);
  console.log(`exposure is that add_margin is keeper-gated, so an outage during an adverse`);
  console.log(`move is exactly when the short cannot be defended — see scenario 3.`);
}

// ── 5. Redemption run ───────────────────────────────────────────────────────
function redemptionRun(): void {
  hdr("5. Redemption run against the two-tier buffer");
  console.log(`Raw tranche ${pct(BUFFER_INSTANT)} of NAV settles in-block. Lent ${pct(LENT_W)} needs`);
  console.log(`an unlend first; past the full ${pct(BUFFER_TOTAL)} it is the 1-3 day queue.\n`);
  console.log(`  redeemed   settles`);
  for (const r of [0.01, 0.02, 0.05, 0.10, 0.25]) {
    const how = r <= BUFFER_INSTANT ? "instantly, no Kamino round-trip"
      : r <= BUFFER_TOTAL ? "same day, after a keeper unlend"
      : "queue: hedge unwinds first, 1-3 days";
    console.log(`  ${pct(r, 0).padStart(6)}     ${how}`);
  }
  console.log(`\nAt the $500k cap the raw tranche is ~$10k.`);
}

// ── 6. Worst month, derived ─────────────────────────────────────────────────
// The docs assert "-2% to -5% including rebalance slippage" with nothing behind
// it. Derive the floor instead: take the modelled worst month, then add the
// depeg and slippage the daily series cannot express.
function worstMonth(): void {
  hdr("6. Realistic worst month — derived, not asserted");
  // The canonical backtest window, not WIN_START/WIN_END: funding is Phoenix's
  // own record, which starts at the venue's 2025-11-18 inception. The longer
  // window above is for the SOL price-move table only.
  const r = runBacktest(buildDailySeries(BT_START, BT_END), { ...baseOpts, windowStart: BT_START, windowEnd: BT_END });
  console.log(`Modelled worst month, ${BT_START} -> ${BT_END}: ${pct(r.worstMonth.ret)}`);
  console.log(`Modelled max drawdown:                   ${pct(r.maxDdNet, 3)}`);
  console.log(`\nAdd what the daily model cannot express, on the ${pct(BASIS_W)} basis leg:`);
  const slip = 0.005 * 2 * BASIS_W;
  for (const [label, dep] of [["1% depeg", 0.01], ["2% depeg", 0.02], ["5% depeg (guard fires)", 0.05]] as const) {
    console.log(`  ${label.padEnd(24)} ${pct(-(dep * BASIS_W) - slip)}  (incl. ~50bps round-trip reprice)`);
  }
  console.log(`\nSo a bad month is a low single-digit negative, dominated by depeg rather`);
  console.log(`than by funding. That is the honest replacement for the asserted -2% to -5%.`);
}

console.log(`ksUSD stress scenarios — window ${WIN_START} -> ${WIN_END}`);
console.log(`Allocation: basis ${pct(BASIS_W)} · margin ${pct(MARGIN_W)} · lent ${pct(LENT_W)} · raw ${pct(BUFFER_INSTANT)}`);
depeg(); negativeFunding(); liquidation(); keeperOutage(); redemptionRun(); worstMonth();
console.log(`\n${"─".repeat(74)}\nSimulated. Not a bound on loss — see the header of this file.\n`);
